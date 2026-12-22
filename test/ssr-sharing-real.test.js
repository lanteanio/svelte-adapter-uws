// Which concurrent GETs the built runtime hands one render, driven over real
// sockets against /ssr-share (test/fixture/src/routes/ssr-share). A second
// request is sent only once the first has started rendering, so it reaches the
// server while the first is in flight, and `peak` tells whether the two
// rendered at the same time. Each case uses its own target so no case inherits
// another's sharing state; `warm` first renders the target once with a plain
// request, which is what lets a public target be shared.
import { execFile } from 'node:child_process';
import { request } from 'node:http';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { hasUWS, startRealRuntime } from './helpers/real-runtime.js';

(hasUWS ? describe : describe.skip)('SSR response sharing', () => {
	let server;
	let runtimeState;
	let runtimeDedup;
	beforeAll(async () => {
		server = await startRealRuntime();
		runtimeState = await import('./fixture/build/handler/state.js');
		runtimeDedup = await import('./fixture/build/handler/ssr-dedup.js');
	}, 400000);
	afterAll(async () => { await server?.stop(); });

	let target = 0;
	const fresh = (query) => `/ssr-share?case=${++target}&${query}`;

	/** @returns {Promise<{ status: number, headers: any, body: any }>} */
	function get(path, headers = {}, onRequest, raw = false) {
		return new Promise((resolve, reject) => {
			const req = request(server.httpUrl + path, { headers }, (res) => {
				const chunks = [];
				res.on('data', (chunk) => chunks.push(chunk));
				res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: raw ? Buffer.concat(chunks) : Buffer.concat(chunks).toString() }));
				res.on('error', reject);
			});
			req.setTimeout(10000, () => req.destroy(new Error('response deadline')));
			req.on('error', reject);
			onRequest?.(req);
			req.end();
		});
	}

	const stats = async (reset = false) => JSON.parse((await get('/ssr-share?stats=1' + (reset ? '&reset=1' : ''))).body);
	const warm = (path, headers = {}) => get(path, { 'x-delay': '0', ...headers });

	async function rendering(count) {
		for (let i = 0; (await stats()).renders < count; i++) {
			if (i > 400) throw new Error('the first request never started rendering');
			await new Promise((resolve) => setTimeout(resolve, 5));
		}
	}

	/** Send `first`, wait until it renders, then send `second` while it still does. */
	async function pair(path, first = {}, second = {}) {
		const before = await stats(true);
		const a = get(path, first);
		await rendering(before.renders + 1);
		const b = get(path, second);
		const [ra, rb] = await Promise.all([a, b]);
		const after = await stats();
		return { a: ra, b: rb, renders: after.renders - before.renders, guards: after.guards - before.guards, peak: after.peak };
	}

	const A = { 'x-context': 'a' };
	const B = { 'x-context': 'b' };

	it('exposes the current sharing contract from the generated build', () => {
		expect(Object.isFrozen(runtimeDedup.SSR_SHARING_CONTRACT)).toBe(true);
		expect(runtimeDedup.SSR_SHARING_CONTRACT).toEqual({
			version: 2,
			sMaxAgeZeroDeclines: true
		});
		expect(runtimeDedup.responseMayBeShared(new Response('x', { headers: { 'cache-control': 's-maxage=0' } }))).toBe(false);
		expect(runtimeDedup.responseMayBeShared(new Response('x', { headers: { 'cache-control': 'public, s-maxage=0' } }))).toBe(false);
		expect(runtimeDedup.responseMayBeShared(new Response('x', { headers: { 'cache-control': 'public' } }))).toBe(true);
		expect(runtimeDedup.responseMayBeShared(new Response('x', { headers: { 'cache-control': 's-maxage=60' } }))).toBe(true);
	});

	it.each([
		['no Cache-Control', ''],
		['private', 'cc=private'],
		['no-store', 'cc=no-store'],
		['private, no-store', 'cc=private%2C%20no-store'],
		['public with no-cache', 'cc=public%2C%20no-cache'],
		['max-age alone', 'cc=max-age%3D60'],
		['s-maxage=0 alone', 'cc=s-maxage%3D0'],
		['public with s-maxage=0', 'cc=public%2C%20s-maxage%3D0'],
		['s-maxage=0 before public', 'cc=s-maxage%3D0%2C%20public'],
		['s-maxage=00', 'cc=s-maxage%3D00'],
		['missing s-maxage value', 'cc=public%2C%20s-maxage'],
		['empty s-maxage value', 'cc=public%2C%20s-maxage%3D'],
		['invalid s-maxage value with public', 'cc=public%2C%20s-maxage%3Dabc'],
		['quoted zero s-maxage with public', 'cc=public%2C%20s-maxage%3D%220%22'],
		['quoted positive s-maxage with public', 'cc=public%2C%20s-maxage%3D%2260%22'],
		['s-maxage=0 behind a no-break space', 'cc=public%2C%C2%A0s-maxage%3D0'],
		['private before a no-break space', 'cc=public%2C%20private%C2%A0'],
		['private without its comma', 'cc=public%2C%20max-age%3D60%20private'],
		['repeated s-maxage ending in zero', 'cc=s-maxage%3D60%2C%20s-maxage%3D0'],
		['repeated s-maxage starting with zero', 'cc=s-maxage%3D0%2C%20s-maxage%3D60'],
		['repeated Cache-Control headers with public and s-maxage=0', 'cc=public&cc=s-maxage%3D0'],
		['repeated Cache-Control headers with positive then zero s-maxage', 'cc=s-maxage%3D60&cc=s-maxage%3D0']
	])('renders each caller for itself, without waiting, when the target answers with %s', async (_name, query) => {
		const path = fresh(query);
		await warm(path);
		const r = await pair(path, A, B);
		expect(r.a.body).toBe('context=a accept=-');
		expect(r.b.body, 'the waiter must not receive the first caller\'s render').toBe('context=b accept=-');
		expect(r.renders).toBe(2);
		expect(r.peak, 'a target that never answers publicly makes nobody wait').toBe(2);
	});

	it.each([
		['public', 'cc=public'],
		['public, max-age=0', 'cc=public%2C%20max-age%3D0'],
		['public, max-age', 'cc=public%2C%20max-age%3D60'],
		['s-maxage', 'cc=s-maxage%3D60'],
		['public, s-maxage', 'cc=public%2C%20s-maxage%3D60'],
		['repeated positive s-maxage', 'cc=s-maxage%3D60%2C%20s-maxage%3D120'],
		['repeated Cache-Control headers with positive s-maxage', 'cc=s-maxage%3D60&cc=s-maxage%3D120'],
		['public, varying on Accept-Encoding', 'cc=public&vary=Accept-Encoding']
	])('hands one %s render to a concurrent waiter', async (_name, query) => {
		const path = fresh(query);
		await warm(path);
		const r = await pair(path, A, B);
		expect(r.a.body).toBe('context=a accept=-');
		expect(r.b.body).toBe('context=a accept=-');
		expect(r.renders).toBe(1);
	});

	it('retains one complete buffer across 65 blocked identity writers until they drain', async () => {
		const fixture = fileURLToPath(new URL('../bench/ssr-waiter-memory.mjs', import.meta.url));
		const { stdout } = await promisify(execFile)(process.execPath, ['--expose-gc', fixture], { timeout: 30000 });
		const sample = JSON.parse(stdout.split('\n').find(line => line.startsWith('{"waiters":')));
		expect(sample).toMatchObject({ waiters: 64, pending: 65, unique: 1, verified: 64, bytes: 524288 });
		// Allow runner and GC variation, while keeping the bound independent
		// of a 512 KiB allocation for every blocked waiter.
		expect(sample.arrayBufferDelta).toBeLessThan(4 * sample.bytes);
	}, 35000);

	it('serves the same bytes with independently negotiated framing when another waiter disconnects', async () => {
		const path = fresh('cc=public&full=1');
		await warm(path);
		const before = await stats();
		const requests = [get(path, A, undefined, true)];
		await rendering(before.renders + 1);
		let abort;
		const abandoned = get(path, B, req => { abort = () => req.destroy(); }).catch(() => null);
		for (const coding of ['gzip', 'br', 'identity']) {
			requests.push(get(path, { ...B, 'accept-encoding': coding }, undefined, true));
		}
		await new Promise(resolve => setTimeout(resolve, 50));
		abort();
		expect(await abandoned).toBeNull();
		const expected = Buffer.from('context=a accept=-'.padEnd(512 * 1024, '.'));
		const results = await Promise.all(requests);
		for (let i = 0; i < results.length; i++) {
			const { status, headers, body } = results[i];
			const encoding = [undefined, 'gzip', 'br', undefined][i];
			expect(status).toBe(200);
			expect(headers['cache-control']).toBe('public');
			expect(headers['content-encoding']).toBe(encoding);
			expect(headers['content-length']).toBe(String(body.length));
			expect(headers['transfer-encoding']).toBeUndefined();
			const plain = encoding === 'gzip' ? gunzipSync(body) : encoding === 'br' ? brotliDecompressSync(body) : body;
			expect(plain.equals(expected)).toBe(true);
		}
		expect((await stats()).renders - before.renders).toBe(1);
	});

	it.each([
		['br', 'private', 'br'],
		['br;q=0, gzip', 'private', 'gzip'],
		['identity', 'private', undefined],
		['br, gzip', 'private, no-transform', undefined]
	])('negotiates %s for %s responses that set a cookie', async (accepted, cacheControl, encoding) => {
		const path = fresh('full=1&delay=0');
		const headers = { 'accept-encoding': accepted, 'x-cc': cacheControl };
		const plain = await get(path, headers, undefined, true);
		const tagged = await get(path, { ...headers, 'x-cookie': '1' }, undefined, true);

		expect(plain.status).toBe(200);
		expect(tagged.status).toBe(200);
		expect(plain.headers['set-cookie']).toBeUndefined();
		expect(tagged.headers['set-cookie']).toEqual(['seen=1; Path=/']);
		expect(tagged.headers['cache-control']).toBe(cacheControl);
		expect(plain.headers['content-encoding']).toBe(encoding);
		expect(tagged.headers['content-encoding']).toBe(encoding);
		expect(tagged.headers['content-length']).toBe(String(plain.body.length));
		expect(tagged.body.equals(plain.body)).toBe(true);
		const decoded = encoding === 'br' ? brotliDecompressSync(tagged.body)
			: encoding === 'gzip' ? gunzipSync(tagged.body) : tagged.body;
		expect(decoded.equals(Buffer.from('context=- accept=-'.padEnd(512 * 1024, '.')))).toBe(true);
	});

	it('makes nobody wait on a target no render has answered publicly yet', async () => {
		const r = await pair(fresh('cc=public'), A, B);
		expect(r.b.body).toBe('context=b accept=-');
		expect(r.peak).toBe(2);
	});

	it.each([
		['no Cache-Control', { 'x-cc': 'none' }],
		['private', { 'x-cc': 'private' }],
		['no-store', { 'x-cc': 'no-store' }],
		['public with no-cache', { 'x-cc': 'public, no-cache' }],
		['s-maxage=0', { 'x-cc': 's-maxage=0' }],
		['public with s-maxage=0', { 'x-cc': 'public, s-maxage=0' }],
		['public with invalid s-maxage', { 'x-cc': 'public, s-maxage=abc' }],
		['public with quoted s-maxage', { 'x-cc': 'public, s-maxage="0"' }],
		['repeated s-maxage with zero', { 'x-cc': 's-maxage=60, s-maxage=0' }],
		['a Set-Cookie', { 'x-cookie': '1' }],
		['a Vary on a request header', { 'x-vary': 'x-context' }],
		['Vary: *', { 'x-vary': '*' }],
		['its own Content-Encoding', { 'x-encoding': 'gzip' }],
		['a partial answer', { 'x-status': '206' }]
	])('keeps a render answered with %s from the waiter of a public target, which renders its own', async (_name, leader) => {
		const path = fresh('cc=public');
		await warm(path);
		const r = await pair(path, { ...A, ...leader }, B);
		expect(r.b.status).toBe(200);
		expect(r.b.body).toBe('context=b accept=-');
		expect(r.renders).toBe(2);
		expect(r.peak, 'the waiter joined the render and only then rendered its own').toBe(1);
	});

	it('never hands an answer authorized by a header of the route\'s own to a caller without it', async () => {
		const path = fresh('guard=1');
		await warm(path);
		const r = await pair(path, { 'x-scrape-token': 'open' }, {});
		expect(r.a.status).toBe(200);
		expect(r.a.body).toBe('guarded');
		expect(r.b.status).toBe(401);
		expect(r.b.body).toBe('denied');
		expect(r.guards).toBe(2);
	});

	it('never hands a refusal to a caller who would be authorized', async () => {
		const path = fresh('guard=1');
		await warm(path);
		const r = await pair(path, {}, { 'x-scrape-token': 'open' });
		expect(r.a.status).toBe(401);
		expect(r.b.status).toBe(200);
		expect(r.b.body).toBe('guarded');
	});

	const ownRender = [
		['Cookie', { cookie: 'session=b' }],
		['Authorization', { authorization: 'Bearer b' }],
		['Proxy-Authorization', { 'proxy-authorization': 'Basic Yjpi' }],
		['Cache-Control: no-cache', { 'cache-control': 'no-cache' }],
		['Cache-Control: no-store', { 'cache-control': 'no-store' }],
		['Pragma: no-cache', { pragma: 'no-cache' }],
		['Range', { range: 'bytes=0-3' }],
		['If-None-Match', { 'if-none-match': '"x"' }],
		['If-Modified-Since', { 'if-modified-since': 'Mon, 30 Nov 2026 00:00:00 GMT' }],
		['x-sveltekit-pathname', { 'x-sveltekit-pathname': '/elsewhere' }],
		['x-sveltekit-error', { 'x-sveltekit-error': 'true' }]
	];

	it.each(ownRender)('a waiter that sends %s renders for itself on a public target', async (_name, extra) => {
		const path = fresh('cc=public');
		await warm(path);
		const r = await pair(path, A, { ...B, ...extra });
		expect(r.b.body).toBe('context=b accept=-');
		expect(r.renders).toBe(2);
		expect(r.peak).toBe(2);
	});

	it.each(ownRender)('a first caller that sends %s never leads a shared render', async (_name, extra) => {
		const path = fresh('cc=public');
		await warm(path);
		const r = await pair(path, { ...A, ...extra }, B);
		expect(r.b.body).toBe('context=b accept=-');
		expect(r.renders).toBe(2);
		expect(r.peak).toBe(2);
	});

	it('joins only a render started for the same Accept, and renders at once for another', async () => {
		const path = fresh('cc=public&vary=Accept');
		await warm(path, { accept: 'text/html' });
		const apart = await pair(path, { accept: 'text/html', ...A }, { accept: 'application/json', ...B });
		expect(apart.b.body).toBe('context=b accept=application/json');
		expect(apart.renders).toBe(2);
		expect(apart.peak, 'a render for another Accept is not waited for').toBe(2);
		const together = await pair(path, { accept: 'text/html', ...A }, { accept: 'text/html', ...B });
		expect(together.b.body).toBe('context=a accept=text/html');
		expect(together.renders).toBe(1);
	});

	it('keeps an Accept\'s public answer when a render for another Accept answers otherwise', async () => {
		const path = fresh('cc=public');
		await warm(path, { accept: 'text/html' });
		await warm(path, { accept: 'application/json', 'x-cc': 'private' });
		const r = await pair(path, { accept: 'text/html', ...A }, { accept: 'text/html', ...B });
		expect(r.b.body).toBe('context=a accept=text/html');
		expect(r.renders).toBe(1);
	});

	it('makes nobody wait for an Accept no render has answered publicly lately', async () => {
		const path = fresh('cc=public');
		await warm(path, { accept: 'text/html' });
		const r = await pair(path, { accept: 'application/json', ...A }, { accept: 'application/json', ...B });
		expect(r.b.body).toBe('context=b accept=application/json');
		expect(r.renders).toBe(2);
		expect(r.peak).toBe(2);
	});

	it('makes nobody wait on a public target whose body streams', async () => {
		const path = fresh('cc=public&stream=1');
		await warm(path);
		const r = await pair(path, A, B);
		expect(r.a.body).toBe('context=a accept=-');
		expect(r.b.body).toBe('context=b accept=-');
		expect(r.peak, 'a body that streams is no public answer').toBe(2);
	});

	it('keeps the headers at body completion for every caller while compression runs', async () => {
		const path = fresh('cc=public&full=1');
		await warm(path);
		const before = await stats();
		const codings = ['gzip', 'br', 'gzip'];
		const leader = get(path, { ...A, 'x-after': '1', 'accept-encoding': codings[0] }, undefined, true);
		await rendering(before.renders + 1);
		const waiters = codings.slice(1).map(coding => get(path, { ...B, 'accept-encoding': coding }, undefined, true));
		const results = await Promise.all([leader, ...waiters]);
		const after = await stats();
		expect(after.renders - before.renders).toBe(1);
		expect(after.changes - before.changes).toBe(1);
		const expected = Buffer.from('context=a accept=-'.padEnd(512 * 1024, '.'));
		for (const [i, { status, headers, body }] of results.entries()) {
			expect(status).toBe(200);
			expect(headers['set-cookie']).toBeUndefined();
			expect(headers['x-added']).toBeUndefined();
			expect(headers['x-kept']).toBe('from-body');
			expect(headers['cache-control']).toBe('public');
			expect(headers['content-type']).toBe('text/plain');
			expect(headers.etag).toBe('W/"original"');
			expect(headers.vary).toBe('Accept, Accept-Encoding');
			expect(headers['content-encoding']).toBe(codings[i]);
			expect(headers['content-length']).toBe(String(body.length));
			const plain = codings[i] === 'gzip' ? gunzipSync(body) : brotliDecompressSync(body);
			expect(plain.equals(expected)).toBe(true);
		}
	});

	it('reads the headers of a shared answer after its body, so a cookie set meanwhile stays with its caller', async () => {
		const path = fresh('cc=public');
		await warm(path);
		const r = await pair(path, { ...A, 'x-late': '1' }, B);
		expect(r.a.headers['set-cookie']).toEqual(['late=1; Path=/']);
		expect(r.b.headers['set-cookie']).toBeUndefined();
		expect(r.b.body).toBe('context=b accept=-');
		expect(r.renders).toBe(2);
		expect(r.peak, 'the waiter joined the render and only then rendered its own').toBe(1);
	});

	it('keeps a missing Accept apart from an empty one', async () => {
		const path = fresh('cc=public');
		await warm(path);
		const r = await pair(path, A, { accept: '', ...B });
		expect(r.b.body).toBe('context=b accept=');
		expect(r.renders).toBe(2);
		expect(r.peak).toBe(2);
	});

	it('stops making requests wait once the target answers otherwise, and starts again after its next public answer', async () => {
		const path = fresh('cc=public');
		await warm(path);
		await warm(path, { 'x-cc': 'private' });
		const cold = await pair(path, A, B);
		expect(cold.b.body).toBe('context=b accept=-');
		expect(cold.peak).toBe(2);
		const shared = await pair(path, A, B);
		expect(shared.b.body).toBe('context=a accept=-');
		expect(shared.renders).toBe(1);
	});

	it('lets the waiters of a leader that went away go at once, and one of them leads the others', async () => {
		const path = fresh('cc=public');
		await warm(path);
		const before = await stats(true);
		let leader;
		// The departed render outlasts the one that takes its place and answers
		// privately, so recording it would stop the sharing checked last.
		const gone = get(path, { ...A, 'x-delay': '700', 'x-cc': 'private' }, (req) => { leader = req; }).catch(() => 'gone');
		await rendering(before.renders + 1);
		const waiters = [get(path, B), get(path, { 'x-context': 'c' })];
		await new Promise((resolve) => setTimeout(resolve, 50));
		leader.destroy();
		expect(await gone).toBe('gone');
		const [rb, rc] = await Promise.all(waiters);
		expect(rb.body, 'the departed render is handed to nobody').not.toContain('context=a');
		expect(rc.body, 'the second waiter joins the render that took its place').toBe(rb.body);
		for (let i = 0; (await stats()).active > 0; i++) {
			if (i > 400) throw new Error('the departed render never ended');
			await new Promise((resolve) => setTimeout(resolve, 5));
		}
		const after = await stats();
		expect(after.renders - before.renders).toBe(2);
		expect(after.peak, 'the new leader starts while the departed render still runs').toBe(2);
		const next = await pair(path, A, B);
		expect(next.renders, 'the target is still shared').toBe(1);
	});

	it('lets the waiters of a leader that went away while it read its answer go, and one of them leads the others', async () => {
		const path = fresh('cc=public');
		await warm(path);
		const before = await stats(true);
		let leader;
		// The render ends at once and its body waits, so the leader goes away
		// while it reads.
		const gone = get(path, { ...A, 'x-delay': '0', 'x-hold': '2000' }, (req) => { leader = req; }).catch(() => 'gone');
		await rendering(before.renders + 1);
		const waiters = [get(path, B), get(path, { 'x-context': 'c' })];
		await new Promise((resolve) => setTimeout(resolve, 100));
		leader.destroy();
		expect(await gone).toBe('gone');
		const [rb, rc] = await Promise.all(waiters);
		expect(rb.body).not.toContain('context=a');
		expect(rc.body, 'the second waiter joins the render that took its place').toBe(rb.body);
		expect((await stats()).renders - before.renders).toBe(2);
	});

	it('lets a waiter follow at most two leaders that went away', async () => {
		const path = fresh('cc=public');
		await warm(path);
		const before = await stats(true);
		const sockets = {};
		const send = (context, headers) => get(path, { 'x-context': context, ...headers }, (req) => { sockets[context] = req; });
		// A request joins the render in flight in the turn that counts it.
		const inFlight = (count) => vi.waitFor(() => expect(runtimeState.counters.inFlightCount).toBe(count), { timeout: 5000, interval: 5 });
		await inFlight(0);
		// Both leaders go away long before their renders would end.
		const a = send('a', { 'x-delay': '2000' }).catch(() => 'gone');
		await rendering(before.renders + 1);
		// Waiters wake in the order they began to wait: b takes a's place,
		// then c takes b's.
		const b = send('b', { 'x-delay': '2000' }).catch(() => 'gone');
		await inFlight(2);
		const c = send('c');
		await inFlight(3);
		const d = send('d');
		await inFlight(4);
		sockets.a.destroy();
		await rendering(before.renders + 2);
		sockets.b.destroy();
		expect(await a).toBe('gone');
		expect(await b).toBe('gone');
		const [rc, rd] = await Promise.all([c, d]);
		expect(rc.body).toBe('context=c accept=-');
		expect(rd.body, 'd has followed two leaders and renders for itself').toBe('context=d accept=-');
		expect((await stats()).renders - before.renders).toBe(4);
		// The abandoned renders must not overlap the next case.
		await inFlight(0);
	}, 15000);

	it('releases departed waiters immediately without waiting for a slow leader', async () => {
		const path = fresh('cc=public');
		await warm(path);
		const before = await stats(true);
		const until = async (predicate, what, timeoutMs = 2000) => {
			const deadline = Date.now() + timeoutMs;
			while (!predicate()) {
				if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
				await new Promise((resolve) => setTimeout(resolve, 10));
			}
		};
		await until(
			() => runtimeState.counters.inFlightCount === 0 && runtimeState.requestSignals.size === 0,
			'prior requests to drain'
		);
		const leader = get(path, { ...A, 'x-delay': '4500' });
		await rendering(before.renders + 1);
		await until(
			() => runtimeState.counters.inFlightCount === 1 && runtimeState.requestSignals.size === 1,
			'only the leader in flight'
		);
		const baseInFlight = runtimeState.counters.inFlightCount;
		const baseSignals = runtimeState.requestSignals.size;
		const waiterCount = 8;
		const sockets = [];
		const waiters = Array.from({ length: waiterCount }, (_, i) =>
			get(path, { 'x-context': 'waiter' + i }, (req) => { sockets.push(req); }).catch(() => 'gone')
		);
		await until(
			() => runtimeState.counters.inFlightCount >= baseInFlight + waiterCount &&
				runtimeState.requestSignals.size >= baseSignals + waiterCount,
			'waiters to join the in-flight render'
		);
		const parkedPool = runtimeState.statePool.length;
		for (const req of sockets) req.destroy();
		expect(await Promise.all(waiters)).toEqual(Array(waiterCount).fill('gone'));
		await until(
			() => runtimeState.counters.inFlightCount === baseInFlight &&
				runtimeState.requestSignals.size === baseSignals,
			'departed waiters to release before the leader finishes',
			2000
		);
		expect(runtimeState.counters.inFlightCount).toBe(baseInFlight);
		expect(runtimeState.requestSignals.size).toBe(baseSignals);
		expect(runtimeState.statePool.length).toBe(parkedPool + waiterCount);
		expect(runtimeState.statePool.every((s) => s.body === null && s.signal === null && s.cancelResponse === null)).toBe(true);
		expect((await stats()).active, 'the leader is still rendering after its waiters released').toBeGreaterThanOrEqual(1);
		const res = await leader;
		expect(res.status).toBe(200);
		expect(res.body).toBe('context=a accept=-');
		expect((await stats()).renders - before.renders).toBe(1);
	}, 15000);

	it('holds at most four renders in flight for one target, one per Accept', async () => {
		const path = fresh('cc=public&vary=Accept');
		const accepts = ['a/1', 'a/2', 'a/3', 'a/4'];
		for (const accept of accepts) await warm(path, { accept });
		const before = await stats(true);
		const slow = accepts.map((accept, i) => get(path, { accept, 'x-delay': '2000', 'x-context': 'slow' + i }));
		await rendering(before.renders + 4);
		// A fifth Accept is remembered in place of the one led on least recently.
		await warm(path, { accept: 'a/5' });
		const r = await pair(path, { accept: 'a/5', ...A }, { accept: 'a/5', ...B });
		await Promise.all(slow);
		expect(r.b.body, 'a fifth Accept cannot lead while four render').toBe('context=b accept=a/5');
	});

	it('lets a request lead for its Accept while a render for another Accept is in flight', async () => {
		const path = fresh('cc=public&vary=Accept');
		await warm(path, { accept: 'text/html' });
		await warm(path, { accept: 'application/json' });
		const before = await stats(true);
		const other = get(path, { accept: 'application/json', 'x-context': 'j' });
		await rendering(before.renders + 1);
		const first = get(path, { accept: 'text/html', ...A });
		await rendering(before.renders + 2);
		const second = get(path, { accept: 'text/html', ...B });
		const [rj, ra, rb] = await Promise.all([other, first, second]);
		expect(rj.body).toBe('context=j accept=application/json');
		expect(ra.body).toBe('context=a accept=text/html');
		expect(rb.body, 'the second html request waits for the first').toBe('context=a accept=text/html');
		expect((await stats()).renders - before.renders).toBe(2);
	});

	it('makes nobody wait on a target whose last render failed', async () => {
		const path = fresh('cc=public');
		await warm(path);
		expect((await warm(path, { 'x-forge': '204' })).status).toBe(500);
		const r = await pair(path, A, B);
		expect(r.b.body).toBe('context=b accept=-');
		expect(r.peak, 'a failed render is no public answer').toBe(2);
	});

	it.each(['204', '600'])('hands a render whose status changed to %s after it was built to no waiter', async (status) => {
		const path = fresh('cc=public');
		await warm(path);
		const r = await pair(path, { ...A, 'x-forge': status }, B);
		expect(r.a.status).toBe(500);
		expect(r.b.status).toBe(200);
		expect(r.b.body).toBe('context=b accept=-');
		expect(r.peak, 'the waiter joined the render and only then rendered its own').toBe(1);
	});

	it('keeps a target shared when its leader goes away with nobody waiting', async () => {
		const path = fresh('cc=public');
		await warm(path);
		const before = await stats(true);
		let leader;
		const gone = get(path, A, (req) => { leader = req; }).catch(() => 'gone');
		await rendering(before.renders + 1);
		leader.destroy();
		expect(await gone).toBe('gone');
		for (let i = 0; (await stats()).active > 0; i++) {
			if (i > 400) throw new Error('the render of the departed leader never ended');
			await new Promise((resolve) => setTimeout(resolve, 5));
		}
		await new Promise((resolve) => setTimeout(resolve, 50));
		const next = await pair(path, A, B);
		expect(next.b.body).toBe('context=a accept=-');
		expect(next.renders).toBe(1);
	});

	it('keeps the renders of different hosts apart', async () => {
		const path = fresh('cc=public');
		await warm(path, { host: 'one.example' });
		await warm(path, { host: 'two.example' });
		const r = await pair(path, { host: 'one.example', ...A }, { host: 'two.example', ...B });
		expect(r.b.body).toBe('context=b accept=-');
		expect(r.renders).toBe(2);
		expect(r.peak).toBe(2);
	});

	it('lets a request join a render in flight while 500 leaders fill the map, and lets no new one lead', async () => {
		const leaders = Array.from({ length: 500 }, () => fresh('cc=public'));
		const extra = fresh('cc=public');
		for (let i = 0; i < leaders.length; i += 50) await Promise.all(leaders.slice(i, i + 50).map((path) => warm(path)));
		await warm(extra);
		const before = await stats(true);
		const slow = { 'x-delay': '6000' };
		// Fifty connections at a time, the next fifty once the last are rendering, so the
		// listen backlog never sees them all at once.
		const running = [];
		for (let i = 0; i < leaders.length; i += 50) {
			running.push(...leaders.slice(i, i + 50).map((path, j) => get(path, { ...slow, 'x-context': 'leader' + (i + j) })));
			await rendering(before.renders + i + 50);
		}
		const [joined, p, q, streamed] = await Promise.all([
			get(leaders[0], { ...slow, 'x-context': 'joiner' }),
			get(extra, { ...slow, 'x-context': 'p' }),
			get(extra, { ...slow, 'x-context': 'q' }),
			// With every place in the sharing buffer held, a ready answer of
			// several chunks still completes and compresses on its own.
			get('/body-chunks?shape=pieces', { 'accept-encoding': 'gzip' })
		]);
		await Promise.all(running);
		expect(joined.body).toBe('context=leader0 accept=-');
		expect(p.body).toBe('context=p accept=-');
		expect(q.body).toBe('context=q accept=-');
		expect(streamed.status).toBe(200);
		expect(streamed.headers['transfer-encoding']).toBeUndefined();
		expect(streamed.headers['content-encoding']).toBe('gzip');
		expect((await stats()).renders - before.renders).toBe(502);
	}, 60000);
});
