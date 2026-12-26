// Dynamic SSR compression bounds and RFC 9110 8.8.3.3 strong-ETag weakening.
//
// 1. Synchronous brotliCompressSync / gzipSync is capped at
//    MAX_DYNAMIC_COMPRESS_BYTES (1 MiB) so multi-megabyte dynamic responses
//    skip main-thread sync compression cleanly instead of stalling the event
//    loop.
// 2. Whenever dynamic Content-Encoding (`br` or `gzip`) is applied to a
//    response carrying a strong ETag (`"..."`), the adapter weakens it to
//    `W/"..."` per RFC 9110 8.8.3.3. Already-weak ETags (`W/"..."`) and
//    uncompressed responses preserve their ETag verbatim.

import { describe, it, expect, beforeAll } from 'vitest';
import { randomBytes } from 'node:crypto';
import { brotliDecompressSync, gunzipSync, gzipSync } from 'node:zlib';
import { createRequire } from 'node:module';
import { buildFixtureOnce } from './helpers/fixture-build.js';
import { streamOwnedBytes } from '../src/runtime/handler/ssr-dedup.js';

function bindingLoads() {
	try {
		createRequire(import.meta.url).resolve('uWebSockets.js');
		return true;
	} catch {
		return false;
	}
}

const describeMaybe = bindingLoads() ? describe : describe.skip;

/**
 * Stand-in uWS HttpResponse recording status, headers, and body across
 * `res.end`, `res.tryEnd` + `res.onWritable`, `res.write`, and
 * `res.endWithoutBody`.
 *
 * @param {{ partialFirstTryEnd?: boolean }} [opts]
 */
function createRecorder(opts = {}) {
	const rec = {
		status: '',
		/** @type {[string, string][]} */
		headers: [],
		/** @type {Buffer[]} */
		chunks: [],
		body: Buffer.alloc(0),
		usedTryEnd: false,
		headLength: -1,
		ended: false,
		res: /** @type {any} */ (null)
	};
	/** @type {((offset: number) => boolean) | null} */
	let writableCb = null;
	let sent = 0;

	const res = {
		cork(/** @type {() => void} */ fn) { fn(); return res; },
		writeStatus(/** @type {string} */ status) { rec.status = status; return res; },
		writeHeader(/** @type {string} */ key, /** @type {string | Uint8Array} */ value) {
			const text = typeof value === 'string' ? value : Buffer.from(value).toString('latin1');
			rec.headers.push([key, text]);
			return res;
		},
		end(/** @type {Uint8Array | string | undefined} */ chunk) {
			rec.endedWith = chunk;
			if (chunk !== undefined) rec.chunks.push(Buffer.from(chunk));
			rec.body = Buffer.concat(rec.chunks);
			rec.ended = true;
			return res;
		},
		endWithoutBody(/** @type {number} */ length = -1) {
			rec.headLength = length;
			rec.ended = true;
			return res;
		},
		write(/** @type {Uint8Array} */ chunk) {
			rec.chunks.push(Buffer.from(chunk));
			return true;
		},
		tryEnd(/** @type {Uint8Array} */ chunk, /** @type {number} */ total) {
			rec.usedTryEnd = true;
			const buf = Buffer.from(chunk);
			if (opts.partialFirstTryEnd && sent === 0 && buf.byteLength > 1024) {
				const slice = buf.subarray(0, 1024);
				rec.chunks.push(slice);
				sent += slice.byteLength;
				return [false, false];
			}
			rec.chunks.push(buf);
			sent += buf.byteLength;
			const done = sent >= total;
			if (done) {
				rec.body = Buffer.concat(rec.chunks);
				rec.ended = true;
			}
			return [true, done];
		},
		onWritable(/** @type {(offset: number) => boolean} */ cb) {
			writableCb = cb;
			if (sent > 0 && !rec.ended) {
				queueMicrotask(() => {
					if (writableCb) writableCb(sent);
				});
			}
			return res;
		},
		close() { rec.ended = true; return res; }
	};
	rec.res = res;
	return rec;
}

/** @param {{ headers: [string, string][] }} rec @param {string} name */
function headerOf(rec, name) {
	const hit = rec.headers.find(([k]) => k === name);
	return hit ? hit[1] : undefined;
}

/**
 * Create a single-chunk Response whose bytes are immediately readable.
 * @param {Uint8Array | string} payload
 * @param {Record<string, string>} headers
 * @param {number} [status]
 */
function singleChunkResponse(payload, headers, status = 200) {
	const bytes = typeof payload === 'string' ? Buffer.from(payload) : payload;
	return new Response(streamOwnedBytes(bytes), { status, headers });
}

describeMaybe('SSR dynamic compression ceiling and strong-ETag weakening', () => {
	/** @type {(res: any, response: Response, state: any, acceptEncoding?: string, headOnly?: boolean, target?: string, requestId?: string, shared?: object) => Promise<void>} */
	let writeResponse;
	/** @type {(value: string) => string} */
	let weakenStrongEtag;
	/** @type {number} */
	let MAX_DYNAMIC_COMPRESS_BYTES;

	beforeAll(async () => {
		expect(buildFixtureOnce(), 'fixture build must succeed for this integration test').toBe(true);
		({ writeResponse, weakenStrongEtag, MAX_DYNAMIC_COMPRESS_BYTES } = await import('./fixture/build/handler/ssr.js'));
	}, 240000);

	describe('MAX_DYNAMIC_COMPRESS_BYTES and weakenStrongEtag', () => {
		it('caps synchronous dynamic compression at 1 MiB', () => {
			expect(MAX_DYNAMIC_COMPRESS_BYTES).toBe(1024 * 1024);
		});

		it('weakens quoted strong ETags and leaves weak or non-quoted values untouched', () => {
			expect(weakenStrongEtag('"abc"')).toBe('W/"abc"');
			expect(weakenStrongEtag('  "abc"  ')).toBe('W/"abc"');
			expect(weakenStrongEtag('""')).toBe('W/""');
			expect(weakenStrongEtag('W/"abc"')).toBe('W/"abc"');
			expect(weakenStrongEtag('w/"abc"')).toBe('w/"abc"');
			expect(weakenStrongEtag('unquoted')).toBe('unquoted');
		});
	});

	describe('dynamic compression byte ceiling', () => {
		it('compresses a compressible response at exactly MAX_DYNAMIC_COMPRESS_BYTES and weakens its strong ETag', async () => {
			const exact = Buffer.alloc(MAX_DYNAMIC_COMPRESS_BYTES, 0x61); // 1 MiB of 'a'
			const rec = createRecorder();
			const res = singleChunkResponse(exact, { 'content-type': 'text/plain', etag: '"exact-1m"' });

			await writeResponse(rec.res, res, { aborted: false }, 'gzip');

			expect(headerOf(rec, 'content-encoding')).toBe('gzip');
			expect(headerOf(rec, 'vary')).toBe('Accept-Encoding');
			expect(headerOf(rec, 'etag')).toBe('W/"exact-1m"');
			expect(rec.body.byteLength).toBeLessThan(exact.byteLength);
			expect(gunzipSync(rec.body).equals(exact)).toBe(true);
		});

		it('skips synchronous dynamic compression above MAX_DYNAMIC_COMPRESS_BYTES (1 MiB + 1 byte) and keeps strong ETag', async () => {
			const over = Buffer.alloc(MAX_DYNAMIC_COMPRESS_BYTES + 1, 0x61);
			const rec = createRecorder();
			const res = singleChunkResponse(over, { 'content-type': 'text/html; charset=utf-8', etag: '"over-1m"' });

			await writeResponse(rec.res, res, { aborted: false }, 'br, gzip');

			expect(headerOf(rec, 'content-encoding')).toBeUndefined();
			expect(headerOf(rec, 'vary')).toBeUndefined();
			expect(headerOf(rec, 'etag')).toBe('"over-1m"');
			expect(rec.body.byteLength).toBe(over.byteLength);
			expect(rec.body.equals(over)).toBe(true);
		});

		it('skips synchronous dynamic compression for multi-MB responses', async () => {
			const twoMb = Buffer.alloc(2 * 1024 * 1024, 0x78);
			const rec = createRecorder();
			const res = singleChunkResponse(twoMb, { 'content-type': 'application/json', etag: '"two-mb"' });

			await writeResponse(rec.res, res, { aborted: false }, 'br');

			expect(headerOf(rec, 'content-encoding')).toBeUndefined();
			expect(headerOf(rec, 'etag')).toBe('"two-mb"');
			expect(rec.body.byteLength).toBe(twoMb.byteLength);
		});
	});

	describe('RFC 9110 8.8.3.3 strong-ETag weakening on dynamically compressed responses', () => {
		const html = '<html><body>' + 'hello dynamic ssr compression '.repeat(120) + '</body></html>';

		it.each([
			[1023, 'br', undefined],
			[1024, 'br', 'br'],
			[1024, 'br;q=0, gzip', 'gzip'],
			[1024 * 1024, 'gzip', 'gzip'],
			[1024 * 1024 + 1, 'gzip', undefined]
		])('negotiates a response with Set-Cookie at %i bytes for %s', async (size, accepted, expected) => {
			const rec = createRecorder();
			const body = Buffer.alloc(size, 0x61);
			const res = singleChunkResponse(body, {
				'content-type': 'text/html', etag: '"original"', 'set-cookie': 'locale=en'
			});
			await writeResponse(rec.res, res, { aborted: false }, accepted);
			expect(headerOf(rec, 'set-cookie')).toBe('locale=en');
			expect(headerOf(rec, 'content-encoding')).toBe(expected);
			expect(headerOf(rec, 'etag')).toBe(expected ? 'W/"original"' : '"original"');
			const plain = expected === 'br' ? brotliDecompressSync(rec.body)
				: expected === 'gzip' ? gunzipSync(rec.body) : rec.body;
			expect(plain.equals(body)).toBe(true);
		});

		it('compresses under a Cache-Control that is malformed but does not ask for the original bytes', async () => {
			const rec = createRecorder();
			const res = singleChunkResponse(html, { 'content-type': 'text/html', 'cache-control': 'private, extra="unterminated' });
			await writeResponse(rec.res, res, { aborted: false }, 'gzip');
			expect(headerOf(rec, 'content-encoding')).toBe('gzip');
			expect(gunzipSync(rec.body).toString()).toBe(html);
		});

		it.each([
			['public, No-Transform, max-age=60', {}],
			['no-transform', { 'set-cookie': 'locale=en' }],
			['extra="unterminated, no-transform', { 'set-cookie': 'locale=en' }]
		])('preserves the original bytes and validator for Cache-Control %s', async (value, extra) => {
			const rec = createRecorder();
			const res = singleChunkResponse(html, { 'content-type': 'text/html', etag: '"original"', 'cache-control': value, ...extra });
			await writeResponse(rec.res, res, { aborted: false }, 'br, gzip');
			expect(headerOf(rec, 'cache-control')).toBe(value);
			expect(headerOf(rec, 'set-cookie')).toBe(extra['set-cookie']);
			expect(headerOf(rec, 'content-encoding')).toBeUndefined();
			expect(headerOf(rec, 'etag')).toBe('"original"');
			expect(Buffer.from(rec.body).toString()).toBe(html);
		});

		it('keeps compressing when no-transform appears only in a quoted extension', async () => {
			const rec = createRecorder();
			const res = singleChunkResponse(html, { 'content-type': 'text/html', 'cache-control': 'extra="one, no-transform, two"' });
			await writeResponse(rec.res, res, { aborted: false }, 'gzip');
			expect(headerOf(rec, 'content-encoding')).toBe('gzip');
		});

		it('weakens a strong ETag when dynamically compressed with brotli', async () => {
			const rec = createRecorder();
			const res = singleChunkResponse(html, { 'content-type': 'text/html; charset=utf-8', etag: '"strong-br"' });

			await writeResponse(rec.res, res, { aborted: false }, 'br');

			expect(headerOf(rec, 'content-encoding')).toBe('br');
			expect(headerOf(rec, 'vary')).toBe('Accept-Encoding');
			expect(headerOf(rec, 'etag')).toBe('W/"strong-br"');
			expect(brotliDecompressSync(rec.body).toString()).toBe(html);
		});

		it('weakens a strong ETag when dynamically compressed with gzip', async () => {
			const rec = createRecorder();
			const res = singleChunkResponse(html, { 'content-type': 'text/html', etag: '"strong-gz"' });

			await writeResponse(rec.res, res, { aborted: false }, 'gzip');

			expect(headerOf(rec, 'content-encoding')).toBe('gzip');
			expect(headerOf(rec, 'vary')).toBe('Accept-Encoding');
			expect(headerOf(rec, 'etag')).toBe('W/"strong-gz"');
			expect(gunzipSync(rec.body).toString()).toBe(html);
		});

		it('weakens a strong ETag on the bounded large-body (tryEnd) path when compressed size exceeds 64 KiB', async () => {
			// Mix incompressible random hex (96 KiB) with compressible padding (256 KiB)
			// so total is <= 1 MiB and gzipped output stays > 64 KiB (SSR_BACKPRESSURE_THRESHOLD).
			const mixed = Buffer.concat([
				randomBytes(120 * 1024),
				Buffer.alloc(200 * 1024, 0x61)
			]);
			const gzSize = gzipSync(mixed, { level: 6 }).byteLength;
			expect(gzSize).toBeGreaterThan(64 * 1024);
			expect(gzSize).toBeLessThan(mixed.byteLength);

			const rec = createRecorder({ partialFirstTryEnd: true });
			const res = singleChunkResponse(mixed, { 'content-type': 'text/plain', etag: '"bounded-strong"' });

			await writeResponse(rec.res, res, { aborted: false }, 'gzip');

			expect(rec.usedTryEnd).toBe(true);
			expect(headerOf(rec, 'content-encoding')).toBe('gzip');
			expect(headerOf(rec, 'vary')).toBe('Accept-Encoding');
			expect(headerOf(rec, 'etag')).toBe('W/"bounded-strong"');
			expect(gunzipSync(rec.body).equals(mixed)).toBe(true);
		});

		it('leaves already-weak ETags untouched when dynamically compressed', async () => {
			for (const ae of ['br', 'gzip']) {
				const rec = createRecorder();
				const res = singleChunkResponse(html, { 'content-type': 'text/html', etag: 'W/"already-weak"' });

				await writeResponse(rec.res, res, { aborted: false }, ae);

				expect(headerOf(rec, 'content-encoding')).toBe(ae);
				expect(headerOf(rec, 'etag')).toBe('W/"already-weak"');
			}
		});

		it('preserves strong ETags on uncompressed responses across all skip conditions', async () => {
			// 1. No Accept-Encoding
			{
				const rec = createRecorder();
				await writeResponse(rec.res, singleChunkResponse(html, { 'content-type': 'text/html', etag: '"no-ae"' }), { aborted: false }, '');
				expect(headerOf(rec, 'content-encoding')).toBeUndefined();
				expect(headerOf(rec, 'etag')).toBe('"no-ae"');
			}

			// 2. Accept-Encoding: identity
			{
				const rec = createRecorder();
				await writeResponse(rec.res, singleChunkResponse(html, { 'content-type': 'text/html', etag: '"id-only"' }), { aborted: false }, 'identity');
				expect(headerOf(rec, 'content-encoding')).toBeUndefined();
				expect(headerOf(rec, 'etag')).toBe('"id-only"');
			}

			// 3. Below COMPRESS_MIN_SIZE (< 1024 bytes)
			{
				const rec = createRecorder();
				await writeResponse(rec.res, singleChunkResponse('small body', { 'content-type': 'text/html', etag: '"small"' }), { aborted: false }, 'br');
				expect(headerOf(rec, 'content-encoding')).toBeUndefined();
				expect(headerOf(rec, 'etag')).toBe('"small"');
			}

			// 4. Non-compressible Content-Type
			{
				const rec = createRecorder();
				await writeResponse(rec.res, singleChunkResponse(html, { 'content-type': 'application/octet-stream', etag: '"binary"' }), { aborted: false }, 'br');
				expect(headerOf(rec, 'content-encoding')).toBeUndefined();
				expect(headerOf(rec, 'etag')).toBe('"binary"');
			}

			// 5. Response already carries Content-Encoding from the app
			{
				const preCompressed = gzipSync(Buffer.from(html));
				const rec = createRecorder();
				await writeResponse(
					rec.res,
					singleChunkResponse(preCompressed, { 'content-type': 'text/html', 'content-encoding': 'gzip', etag: '"app-pre"' }),
					{ aborted: false },
					'br, gzip'
				);
				expect(headerOf(rec, 'content-encoding')).toBe('gzip');
				expect(headerOf(rec, 'etag')).toBe('"app-pre"');
			}

			// 6. 206 Partial Content, and a Content-Range in bytes on any status
			const range = { 'content-range': `bytes 0-${html.length - 1}/${html.length}` };
			const rows = { 'content-range': 'posts 0-24/319' };
			for (const [status, extra] of /** @type {[number, Record<string, string>][]} */ ([[206, range], [206, {}], [206, rows], [200, range], [200, { 'content-range': 'Bytes */9' }]])) {
				const rec = createRecorder();
				await writeResponse(
					rec.res,
					singleChunkResponse(html, { 'content-type': 'text/plain', ...extra, etag: '"partial"' }, status),
					{ aborted: false },
					'br'
				);
				expect(headerOf(rec, 'content-encoding')).toBeUndefined();
				expect(headerOf(rec, 'etag')).toBe('"partial"');
			}
			// A list says with the same field which rows it has.
			for (const value of ['posts 0-24/319', '0-24/319', 'bytes-of-rows 0-24/319']) {
				const rec = createRecorder();
				await writeResponse(rec.res, singleChunkResponse(html, { 'content-type': 'application/json', 'content-range': value }), { aborted: false }, 'br');
				expect(headerOf(rec, 'content-encoding'), value).toBe('br');
				expect(headerOf(rec, 'content-range')).toBe(value);
			}

			// 7. HEAD request (headOnly = true)
			{
				const rec = createRecorder();
				await writeResponse(rec.res, singleChunkResponse(html, { 'content-type': 'text/html', etag: '"head-tag"' }), { aborted: false }, 'br', true);
				expect(headerOf(rec, 'content-encoding')).toBeUndefined();
				expect(headerOf(rec, 'etag')).toBe('"head-tag"');
			}

			// 8. 304 Not Modified (bodyless)
			{
				const rec = createRecorder();
				await writeResponse(rec.res, new Response(null, { status: 304, headers: { etag: '"revalidated"' } }), { aborted: false }, 'br');
				expect(headerOf(rec, 'content-encoding')).toBeUndefined();
				expect(headerOf(rec, 'etag')).toBe('"revalidated"');
			}

			// 9. Incompressible bytes where compressed output is not smaller
			{
				const incompressible = randomBytes(4096);
				const rec = createRecorder();
				await writeResponse(
					rec.res,
					singleChunkResponse(incompressible, { 'content-type': 'text/plain', etag: '"random-bytes"' }),
					{ aborted: false },
					'gzip'
				);
				expect(headerOf(rec, 'content-encoding')).toBeUndefined();
				expect(headerOf(rec, 'etag')).toBe('"random-bytes"');
			}
		});

		it('shares one body per coding across waiters without reading the stream again', async () => {
			const body = Buffer.from(html);
			const response = new Response(streamOwnedBytes(body), {
				headers: { 'content-type': 'text/html', etag: '"shared"' }
			});
			const shared = { response, body };
			const encodings = ['br', 'gzip', '', 'gzip', 'br', 'br;q=0, gzip;q=0'];
			const writes = await Promise.all(encodings.map(async encoding => {
				const rec = createRecorder();
				await writeResponse(rec.res, response, { aborted: false }, encoding, false, '/', '', shared);
				return rec;
			}));
			expect(response.bodyUsed).toBe(false);
			expect(writes[0].endedWith).toBe(writes[4].endedWith);
			expect(writes[1].endedWith).toBe(writes[3].endedWith);
			expect(brotliDecompressSync(writes[0].body)).toEqual(body);
			expect(gunzipSync(writes[1].body)).toEqual(body);
			for (const i of [2, 5]) {
				expect(writes[i].body).toEqual(body);
				expect(headerOf(writes[i], 'content-encoding')).toBeUndefined();
				expect(headerOf(writes[i], 'etag')).toBe('"shared"');
			}
		});

		it('does not mutate shared dedup headers across compressed and uncompressed waiters', async () => {
			const sharedBytes = Buffer.from(html);
			/** @type {[string, string][]} */
			const sharedHeaders = [
				['content-type', 'text/html; charset=utf-8'],
				['etag', '"shared-v1"'],
				['cache-control', 'public, max-age=60']
			];

			const brRec = createRecorder();
			await writeResponse(
				brRec.res,
				new Response(streamOwnedBytes(sharedBytes), { status: 200, headers: sharedHeaders }),
				{ aborted: false },
				'br'
			);

			const gzRec = createRecorder();
			await writeResponse(
				gzRec.res,
				new Response(streamOwnedBytes(sharedBytes), { status: 200, headers: sharedHeaders }),
				{ aborted: false },
				'gzip'
			);

			const plainRec = createRecorder();
			await writeResponse(
				plainRec.res,
				new Response(streamOwnedBytes(sharedBytes), { status: 200, headers: sharedHeaders }),
				{ aborted: false },
				''
			);

			expect(headerOf(brRec, 'content-encoding')).toBe('br');
			expect(headerOf(brRec, 'etag')).toBe('W/"shared-v1"');
			expect(headerOf(gzRec, 'content-encoding')).toBe('gzip');
			expect(headerOf(gzRec, 'etag')).toBe('W/"shared-v1"');
			expect(headerOf(plainRec, 'content-encoding')).toBeUndefined();
			expect(headerOf(plainRec, 'etag')).toBe('"shared-v1"');
		});

		it('preserves strong ETag on multi-chunk streamed responses', async () => {
			const stream = new ReadableStream({
				start(controller) {
					controller.enqueue(Buffer.from('chunk-1-' + 'a'.repeat(1500)));
					setTimeout(() => {
						controller.enqueue(Buffer.from('chunk-2-' + 'b'.repeat(1500)));
						controller.close();
					}, 10);
				}
			});
			const rec = createRecorder();
			const res = new Response(stream, {
				status: 200,
				headers: { 'content-type': 'text/html', etag: '"streamed-v1"' }
			});

			await writeResponse(rec.res, res, { aborted: false }, 'br');

			expect(headerOf(rec, 'content-encoding')).toBeUndefined();
			expect(headerOf(rec, 'etag')).toBe('"streamed-v1"');
		});
	});
});
