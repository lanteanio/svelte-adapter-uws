// An SSR body whose Response declares its Content-Length goes out framed by
// it, on the built runtime and on every lane: streamed or in hand, credentialed,
// POST, anonymous, or shared (a public target, whose dedup leader buffers
// it). The client sees the
// size up front and the connection stays usable after the body. A body that
// ends short of its declared length or runs past it ends the connection before
// the length completes, leaving the same bytes on the wire whatever the lane
// or the chunking, and the mismatch is reported once per route. A slow reader
// that keeps reading is never cut, a Transfer-Encoding beside the length wins,
// and a chunk whose buffer is detached before it went out fails the response.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import net from 'node:net';
import { createHash } from 'node:crypto';
import { hasUWS, startRealRuntime } from './helpers/real-runtime.js';
import { setOperationalEventSink } from '../src/runtime/diagnostic.js';

const describeUWS = hasUWS ? describe : describe.skip;
const CHUNK = 64 * 1024;

/** The fixture route's body for `chunks` chunks of `size` bytes. */
function expectedBody(chunks, size = CHUNK) {
	const body = Buffer.alloc(chunks * size);
	for (let i = 0; i < chunks; i++) body.fill(i & 255, i * size, (i + 1) * size);
	return body;
}

const lanes = {
	credentialed: { method: 'GET', headers: 'Cookie: session=test\r\n' },
	post: { method: 'POST', headers: 'Content-Length: 0\r\n' },
	anonymous: { method: 'GET', headers: '' },
	// A public target, primed by one render first so the measured request
	// leads a render that is buffered for waiters (see laneExchange).
	shared: { method: 'GET', headers: '', query: '&public=1' }
};

/**
 * Send `count` requests one after another on one keep-alive socket. Each
 * answer is read by its Content-Length, or by chunked coding; resolves with
 * the parsed answers, the bytes past the last complete one, and whether the
 * server closed. `readDelayMs` paces the client: it pauses that long after
 * every read, a slow reader that keeps reading.
 */
function exchange(port, lane, target, { count = 1, pauseMs = 0, readDelayMs = 0, timeoutMs = 15000 } = {}) {
	return new Promise((resolve) => {
		const socket = net.connect({ host: '127.0.0.1', port, highWaterMark: 16 * 1024 });
		const answers = [];
		let storage = Buffer.alloc(0);
		let buffer = storage;
		let closed = false;
		const request = () => socket.write(`${lane.method} ${target} HTTP/1.1\r\nHost: 127.0.0.1\r\n${lane.headers}\r\n`);
		const finish = () => {
			clearTimeout(deadline);
			socket.destroy();
			resolve({ answers, rest: buffer, closed });
		};
		const deadline = setTimeout(finish, timeoutMs);
		const parse = () => {
			for (;;) {
				const end = buffer.indexOf('\r\n\r\n');
				if (end < 0) return;
				const head = buffer.subarray(0, end).toString('latin1');
				let body;
				let consumed;
				if (/\r\ntransfer-encoding: chunked/i.test(head)) {
					const parts = [];
					let at = end + 4;
					for (;;) {
						const line = buffer.indexOf('\r\n', at);
						if (line < 0) return;
						const size = parseInt(buffer.subarray(at, line).toString('latin1'), 16);
						if (buffer.length < line + 2 + size + 2) return;
						parts.push(buffer.subarray(line + 2, line + 2 + size));
						at = line + 2 + size + 2;
						if (size === 0) break;
					}
					body = Buffer.concat(parts);
					consumed = at;
				} else {
					const length = Number(/\r\ncontent-length: (\d+)/i.exec(head)?.[1] ?? NaN);
					if (!Number.isFinite(length) || buffer.length < end + 4 + length) return;
					body = buffer.subarray(end + 4, end + 4 + length);
					consumed = end + 4 + length;
				}
				answers.push({ head, body });
				buffer = buffer.subarray(consumed);
				storage = buffer;
				if (answers.length === count) { finish(); return; }
				request();
			}
		};
		socket.on('data', (chunk) => {
			// Grow geometrically. Recopying the whole response per read stalls
			// the slow-reader test itself and hides actual socket progress.
			const length = buffer.length + chunk.length;
			if (length > storage.length) {
				storage = Buffer.allocUnsafe(Math.max(length, storage.length * 2));
				buffer.copy(storage);
			}
			chunk.copy(storage, buffer.length);
			buffer = storage.subarray(0, length);
			parse();
			if (readDelayMs > 0 && !socket.destroyed) {
				socket.pause();
				setTimeout(() => socket.resume(), readDelayMs);
			}
		});
		socket.on('close', () => { closed = true; finish(); });
		socket.on('error', () => {});
		socket.on('connect', () => {
			request();
			if (pauseMs > 0) {
				socket.pause();
				setTimeout(() => socket.resume(), pauseMs);
			}
		});
	});
}

const lengthHeader = (length) => new RegExp('\\r\\ncontent-length: ' + length + '(\\r\\n|$)', 'i');

/** The head and the body bytes of an answer the connection cut short. */
function truncated(rest) {
	const end = rest.indexOf('\r\n\r\n');
	return { head: rest.subarray(0, end).toString('latin1'), body: rest.subarray(end + 4) };
}

// Body shapes that reach different writers: a stream, several ready chunks
// (streamed on the credentialed, POST and anonymous lanes, buffered whole by
// the shared one), one large ready chunk, one small ready chunk.
const shapes = [
	{ name: 'streamed', query: 'chunks=3', chunks: 3, size: CHUNK },
	{ name: 'ready', query: 'chunks=3&ready=1', chunks: 3, size: CHUNK },
	{ name: 'large single-chunk', query: `chunks=1&size=${3 * CHUNK}&ready=1`, chunks: 1, size: 3 * CHUNK },
	{ name: 'small single-chunk', query: 'chunks=1&size=3000&ready=1', chunks: 1, size: 3000 }
];

describeUWS('SSR bodies framed by their declared length', () => {
	let server;
	/** @type {any[]} */
	const events = [];
	let dispose;
	beforeAll(async () => {
		server = await startRealRuntime({ variant: 'default' });
		dispose = setOperationalEventSink((record) => { events.push(record); });
	}, 400000);
	afterAll(async () => { dispose?.(); await server?.stop(); });

	/** `exchange` on a lane; the shared lane primes its target with one render first. */
	async function laneExchange(name, target, options) {
		const lane = lanes[name];
		if (!lane.query) return exchange(server.port, lane, target, options);
		await exchange(server.port, lane, target + lane.query);
		return exchange(server.port, lane, target + lane.query, options);
	}

	for (const shape of shapes) {
		const total = shape.chunks * shape.size;
		const body = expectedBody(shape.chunks, shape.size);

		it.each(Object.keys(lanes))(`frames a %s ${shape.name} body by its length and keeps the connection`, async (name) => {
			const { answers, closed } = await laneExchange(name, `/declared-stream?${shape.query}`, { count: 2 });
			expect(closed, 'the connection serves the next request').toBe(false);
			expect(answers).toHaveLength(2);
			for (const answer of answers) {
				expect(answer.head).toMatch(/^HTTP\/1\.1 200/);
				expect(answer.head).toMatch(lengthHeader(total));
				expect(answer.head).not.toMatch(/transfer-encoding/i);
				expect(answer.body.equals(body), 'the body, byte for byte').toBe(true);
			}
		});

		it.each(Object.keys(lanes))(`truncates a %s ${shape.name} body that ends short of its declared length`, async (name) => {
			const { answers, rest, closed } = await laneExchange(name, `/declared-stream?${shape.query}&length=${total + 100}`);
			expect(answers, 'no answer completes').toHaveLength(0);
			expect(closed).toBe(true);
			const cut = truncated(rest);
			expect(cut.head).toMatch(lengthHeader(total + 100));
			expect(cut.body.equals(body), 'every byte the body had, nothing more').toBe(true);
		});

		it.each(Object.keys(lanes))(`cuts a %s ${shape.name} body that runs past its declared length before the length completes`, async (name) => {
			const declared = total - 100;
			const { answers, rest, closed } = await laneExchange(name, `/declared-stream?${shape.query}&length=${declared}`);
			expect(answers, 'no answer completes').toHaveLength(0);
			expect(closed).toBe(true);
			const cut = truncated(rest);
			expect(cut.head).toMatch(lengthHeader(declared));
			expect(cut.body.equals(body.subarray(0, declared - 1)), 'exactly the declared length less its last byte').toBe(true);
		});
	}

	it.each(Object.keys(lanes))('closes a %s empty streamed body that declares a nonzero Content-Length', async (name) => {
		const { answers, rest, closed } = await laneExchange(name, '/declared-stream/empty-short?chunks=0&length=10');
		expect(answers, 'no answer completes').toHaveLength(0);
		expect(closed).toBe(true);
		expect(rest.includes('\r\n\r\n'), 'incomplete head never terminates as a complete empty response').toBe(false);
		expect(rest.toString('latin1')).not.toMatch(/content-length/i);
	});

	it.each(Object.keys(lanes))('completes a %s empty streamed body that declares Content-Length 0', async (name) => {
		const { answers, closed } = await laneExchange(name, '/declared-stream?chunks=0&length=0', { count: 2 });
		expect(closed).toBe(false);
		expect(answers).toHaveLength(2);
		for (const answer of answers) {
			expect(answer.head).toMatch(/^HTTP\/1\.1 200/);
			expect(answer.head).toMatch(lengthHeader(0));
			expect(answer.head).not.toMatch(/transfer-encoding/i);
			expect(answer.body.length).toBe(0);
		}
	});

	// One case, because the record of reported routes is process-wide: it fills
	// the record first, so what follows starts from a known state.
	it('reports a mismatch once per route id, and keeps reporting once the record of routes fills', async () => {
		const { reportLengthMismatch, LENGTH_REPORTED_LIMIT } = await import('./fixture/build/handler/ssr.js');
		const reports = (from) => events.slice(from).filter((r) => r.event === 'runtime.ssr.length-mismatch');
		// Paths no route pattern matches are keyed by the path. Past the bound
		// the record starts over instead of going quiet.
		let before = events.length;
		for (let i = 0; i < LENGTH_REPORTED_LIMIT + 5; i++) reportLengthMismatch(`/zz-unrouted/${i}?q=1`, 'id-' + i, 10, 5, 'short');
		expect(reports(before), 'every new path reports, past the bound too').toHaveLength(LENGTH_REPORTED_LIMIT + 5);
		reportLengthMismatch('/zz-unrouted/' + (LENGTH_REPORTED_LIMIT + 4), 'again', 10, 5, 'short');
		expect(reports(before), 'a path reported since the record started over stays quiet').toHaveLength(LENGTH_REPORTED_LIMIT + 5);

		// Two paths of one SvelteKit route are one route.
		before = events.length;
		await exchange(server.port, lanes.credentialed, '/declared-stream/report-a?chunks=2&declare=3');
		await exchange(server.port, lanes.credentialed, '/declared-stream/report-b?chunks=3&declare=2');
		const wire = reports(before);
		expect(wire, 'one report for the route /declared-stream/[[path]]').toHaveLength(1);
		expect(Object.keys(wire[0].attributes).sort()).toEqual(['declaredLength', 'direction', 'observedLength', 'requestId']);
		expect(wire[0].attributes).toMatchObject({ declaredLength: 3 * CHUNK, observedLength: 2 * CHUNK, direction: 'short' });
		expect(wire[0].severity).toBe('warn');

		// A body that runs long reports its direction and what it saw.
		before = events.length;
		await exchange(server.port, lanes.credentialed, '/body-chunks?shape=declared-prefix');
		const long = reports(before);
		expect(long).toHaveLength(1);
		expect(long[0].attributes).toMatchObject({ declaredLength: 8, direction: 'long' });
		expect(long[0].attributes.observedLength).toBeGreaterThan(8);

		// Reset the per-route report set past its bound and verify an empty
		// streamed body declaring a nonzero length reports observedLength 0.
		for (let i = 0; i < LENGTH_REPORTED_LIMIT; i++) reportLengthMismatch(`/zz-reset/${i}`, 'rst-' + i, 10, 0, 'short');
		before = events.length;
		await exchange(server.port, lanes.credentialed, '/declared-stream/empty-report?chunks=0&length=10');
		const emptyShort = reports(before);
		expect(emptyShort).toHaveLength(1);
		expect(emptyShort[0].attributes).toMatchObject({ declaredLength: 10, observedLength: 0, direction: 'short' });
	});

	it.each(Object.keys(lanes))('streams a %s body chunked when its Response carries Transfer-Encoding beside the length', async (name) => {
		const { answers, closed } = await laneExchange(name, '/declared-stream?chunks=3&declare=2&te=1');
		expect(closed).toBe(false);
		expect(answers).toHaveLength(1);
		expect(answers[0].head).toMatch(/\r\ntransfer-encoding: chunked/i);
		expect(answers[0].head).not.toMatch(/content-length/i);
		expect(answers[0].body.equals(expectedBody(3))).toBe(true);
	});

	it('resumes a large framed body for a reader that pauses, without loss or duplication', async () => {
		const size = 1024 * 1024;
		const { answers, closed } = await exchange(server.port, lanes.credentialed, `/declared-stream?chunks=24&size=${size}`, { pauseMs: 300 });
		expect(closed).toBe(false);
		expect(answers).toHaveLength(1);
		const expected = expectedBody(24, size);
		expect(answers[0].body.length).toBe(expected.length);
		expect(createHash('sha256').update(answers[0].body).digest('hex')).toBe(createHash('sha256').update(expected).digest('hex'));
	}, 30000);

	it('closes the response when the reserved final byte is detached before EOF', async () => {
		const before = events.length;
		const body = expectedBody(2, 512);
		const { answers, rest, closed } = await exchange(server.port, lanes.credentialed, '/declared-stream?chunks=2&size=512&detach=tail', { timeoutMs: 2000 });
		expect(answers).toHaveLength(0);
		expect(closed).toBe(true);
		const cut = truncated(rest);
		expect(cut.head).toMatch(lengthHeader(body.length));
		expect(cut.body.equals(body.subarray(0, -1))).toBe(true);
		const failures = () => events.slice(before).filter((record) => record.event === 'runtime.ssr.failed');
		await expect.poll(() => failures().length).toBe(1);
		expect(failures()[0].attributes.error.message).toMatch(/detached/);
	});

	// Where the socket leaves part of a chunk unsent; Windows loopback takes
	// these bodies whole.
	it.skipIf(process.platform !== 'linux').each(['', '&te=1'])('fails the response when a chunk buffer is detached before it went out%s', async (framing) => {
		const before = events.length;
		const size = 16 * 1024 * 1024;
		const { answers, rest, closed } = await exchange(server.port, lanes.credentialed, `/declared-stream?chunks=2&size=${size}&detach=1${framing}`, { pauseMs: 400 });
		expect(answers).toHaveLength(0);
		expect(closed).toBe(true);
		expect(truncated(rest).body.length).toBeLessThan(2 * size);
		await expect.poll(() => events.slice(before).filter((r) => r.event === 'runtime.ssr.failed').length).toBe(1);
		expect(events.slice(before).find((r) => r.event === 'runtime.ssr.failed').attributes.error.message).toMatch(/detached/);
	}, 30000);
});

// The drain deadline counts time without progress. A short deadline, through
// the runtime's timer seam, lets a reader that keeps reading take longer than
// it without the case taking a minute.
describeUWS('a framed body to a slow reader that keeps reading', () => {
	let server;
	let runtime;
	beforeAll(async () => {
		server = await startRealRuntime({ variant: 'default' });
		runtime = await import('./fixture/build/runtime.js');
		runtime.setRuntimeEnv({ timers: { set: (fn, ms, ...args) => setTimeout(fn, ms === 60000 ? 1000 : ms, ...args) } });
	}, 400000);
	afterAll(async () => { runtime?.resetRuntimeEnv(); await server?.stop(); });

	it.skipIf(process.platform !== 'linux')('delivers the whole body however long the reader takes', async () => {
		const size = 16 * 1024 * 1024;
		const started = performance.now();
		const { answers, closed } = await exchange(server.port, lanes.credentialed, `/declared-stream?chunks=2&size=${size}`, { readDelayMs: 5, timeoutMs: 60000 });
		expect(performance.now() - started, 'the read takes longer than the deadline').toBeGreaterThan(1500);
		expect(closed).toBe(false);
		expect(answers).toHaveLength(1);
		expect(answers[0].body.equals(expectedBody(2, size))).toBe(true);
	}, 90000);
});
