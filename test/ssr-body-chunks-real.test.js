import { Agent, request } from 'node:http';
import { gunzipSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { hasUWS, startRealRuntime } from './helpers/real-runtime.js';

function read(url, options = {}) {
	return new Promise((resolve, reject) => {
		const req = request(url, options, res => {
			const chunks = [];
			res.on('data', chunk => { chunks.push(chunk); });
			res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
			res.on('error', reject);
		});
		req.setTimeout(options.deadline ?? 3000, () => req.destroy(new Error('response deadline')));
		req.on('error', reject); req.end();
	});
}

(hasUWS ? describe : describe.skip)('SSR response chunk bytes', () => {
	let server;
	beforeAll(async () => { server = await startRealRuntime({ variant: 'ssrbody' }); }, 400000);
	afterAll(async () => { await server?.stop(); });
	const bytes = [17, 34, 51, 68, 85, 102, 119, 136];
	// A public target is shared once a render of it has answered publicly, so
	// the request a case measures on the shared lane follows one that primes it.
	const prime = (path) => read(server.httpUrl + path).catch(() => {});
	// A public answer with metadata no Response can carry fails before it is
	// noted, so its target is never shared and each request is refused alone;
	// test/ssr-sharing-real.test.js covers a waiter of such a leader.
	it.each(['204', '205', '304', '600', '200&statusText=bad%0D%0Avalue'])('refuses invalid metadata on a public answer: %s', async status => {
		const path = '/body-chunks?shape=invalid-metadata&public=1&status=' + status;
		await prime(path);
		const response = await read(server.httpUrl + path);
		expect(response.status).toBe(500);
		expect(response.headers['x-invalid-metadata']).toBeUndefined();
	});
	// A response rendered for one caller is written as it is, so only what the
	// wire cannot carry is refused: a body after a status that ends the message.
	for (const lane of ['anonymous', 'credentialed']) {
		const headers = lane === 'credentialed' ? { cookie: 'session=test' } : {};
		it.each(['204', '205', '304'])(lane + ' refuses a body on status %s and keeps the connection usable', async status => {
			const agent = new Agent({ keepAlive: true, maxSockets: 1 });
			try {
				const response = await read(server.httpUrl + '/body-chunks?shape=invalid-metadata&status=' + status, { headers, agent });
				expect(response.status).toBe(500);
				expect(response.headers['x-invalid-metadata']).toBeUndefined();
				const next = await read(server.httpUrl + '/body-chunks?shape=bytes', { headers, agent });
				expect([...next.body]).toEqual(bytes);
			} finally { agent.destroy(); }
		});
	}
	// A HEAD writes no body, so its answer keeps the status it was given.
	it.each(['204', '205', '304'])('HEAD answers status %s with its headers alone and keeps the connection usable', async status => {
		const agent = new Agent({ keepAlive: true, maxSockets: 1 });
		try {
			const response = await read(server.httpUrl + '/body-chunks?shape=invalid-metadata&status=' + status, { method: 'HEAD', agent });
			expect(response.status).toBe(Number(status));
			expect(response.body.length).toBe(0);
			const next = await read(server.httpUrl + '/body-chunks?shape=bytes', { agent });
			expect([...next.body]).toEqual(bytes);
		} finally { agent.destroy(); }
	});
	for (const lane of ['anonymous', 'shared', 'credentialed', 'post']) {
		const options = lane === 'post' ? { method: 'POST' } : lane === 'credentialed' ? { headers: { cookie: 'session=test' } } : {};
		// The shared lane is a primed public target, so for a shape whose
		// answer completes its request leads a render that is buffered for
		// waiters before it is written; a shape that fails never marks its
		// target, and its request is read the same way without leading.
		const shared = lane === 'shared';
		const target = (shape) => '/body-chunks?shape=' + shape + (shared ? '&public=1' : '');
		const ready = (shape) => (shared ? prime(target(shape)) : Promise.resolve());
		// The declared length frames the body on every lane, the one the dedup
		// leader buffers whole included, and a body that runs past it is cut
		// before it completes.
		it(`${lane} truncates a body that runs past an inaccurate declared length`, async () => {
			await ready('declared-prefix');
			await expect(read(server.httpUrl + target('declared-prefix'), options)).rejects.toThrow();
		});
		it.each([
			['bytes', bytes], ['buffer', bytes], ['views', [34, 51, 68, 85, 102, 119, 136]],
			['string', [...Buffer.from('Grüße '.repeat(400))]]
		])(`${lane} preserves %s chunks`, async (shape, expected) => {
			await ready(shape);
			const response = await read(server.httpUrl + target(shape), options);
			expect(response.status).toBe(200);
			expect(response.body.length).toBe(expected.length);
			expect(response.body.equals(Buffer.from(expected)), 'the bytes, one for one').toBe(true);
		});
		it.each(['number', 'object'])(`${lane} rejects a %s chunk and cancels its producer`, async shape => {
			await ready(shape);
			const before = await (await fetch(server.httpUrl + '/body-chunks?shape=stats')).json();
			const response = await read(server.httpUrl + target(shape), options);
			expect(response.status).toBe(500);
			const after = await (await fetch(server.httpUrl + '/body-chunks?shape=stats')).json();
			expect(after.cancelled).toBe(before.cancelled + 1);
		});
		it.each(['number-only', 'null-only'])(`${lane} answers a complete 500 when the only chunk (%s) is refused`, async shape => {
			await ready(shape);
			const agent = new Agent({ keepAlive: true, maxSockets: 1 });
			try {
				const response = await read(server.httpUrl + target(shape), { ...options, agent });
				expect(response.status).toBe(500);
				expect(response.body.length).toBe(Number(response.headers['content-length']));
				const next = await read(server.httpUrl + target('bytes'), { ...options, agent });
				expect(next.status).toBe(200);
				expect([...next.body]).toEqual(bytes);
			} finally { agent.destroy(); }
		});
	}
	it('shares exact offset-view bytes of a public response with concurrent anonymous waiters', async () => {
		const path = '/body-chunks?shape=views&defer=1&public=1';
		await prime(path);
		const before = await (await fetch(server.httpUrl + '/body-chunks?shape=stats')).json();
		const responses = await Promise.all([read(server.httpUrl + path), read(server.httpUrl + path)]);
		for (const response of responses) expect([...response.body]).toEqual([34, 51, 68, 85, 102, 119, 136]);
		const after = await (await fetch(server.httpUrl + '/body-chunks?shape=stats')).json();
		expect(after.renders).toBe(before.renders + 1);
	});
	it.each([['GET', ''], ['POST', ''], ['GET', '&public=1']])('compresses a single string chunk on %s%s like its UTF-8 byte equivalent', async (method, query) => {
		const path = '/body-chunks?shape=string' + query;
		if (query) await prime(path);
		const response = await read(server.httpUrl + path, { method, headers: { 'accept-encoding': 'gzip' } });
		expect(response.headers['content-encoding']).toBe('gzip');
		expect(gunzipSync(response.body).toString()).toBe('Grüße '.repeat(400));
	});
	it('leaves a partial answer of several chunks uncompressed', async () => {
		const response = await read(server.httpUrl + '/body-chunks?shape=pieces&partial=1', { headers: { 'accept-encoding': 'gzip', range: 'bytes=0-' } });
		expect(response.status).toBe(206);
		expect(response.headers['content-encoding']).toBeUndefined();
		expect(response.body.toString()).toBe('Grüße '.repeat(400));
	});
	it('compresses the shared copy of each waiter as the leader compresses its own', async () => {
		const path = '/body-chunks?shape=string&defer=1&public=1';
		await prime(path);
		const before = await (await fetch(server.httpUrl + '/body-chunks?shape=stats')).json();
		const gzip = { headers: { 'accept-encoding': 'gzip' } };
		const responses = await Promise.all([read(server.httpUrl + path, gzip), read(server.httpUrl + path, gzip)]);
		for (const response of responses) {
			expect(response.headers['content-encoding']).toBe('gzip');
			expect(gunzipSync(response.body).toString()).toBe('Grüße '.repeat(400));
		}
		const after = await (await fetch(server.httpUrl + '/body-chunks?shape=stats')).json();
		expect(after.renders).toBe(before.renders + 1);
	});
	it('retains credentialed compression protection for string chunks', async () => {
		const response = await read(server.httpUrl + '/body-chunks?shape=string', { headers: { cookie: 'session=test', 'accept-encoding': 'gzip' } });
		expect(response.headers['content-encoding']).toBeUndefined();
		expect(response.body.toString()).toBe('Grüße '.repeat(400));
	});
	it.each([
		['an answer that is not public', '', 'gzip', {}],
		['an answer that is not public, without Accept-Encoding', '', undefined, {}],
		['a hard reload, which may not share', '', 'gzip', { 'cache-control': 'no-cache', pragma: 'no-cache' }],
		['a shared public answer', '&public=1', 'gzip', {}]
	])('frames a ready body of several chunks by its length and compresses it as one: %s', async (_name, query, coding, extra) => {
		// Every uncredentialed GET is read whole before it is written, whether
		// it may share or not, so its framing never depends on sharing.
		const path = '/body-chunks?shape=pieces' + query;
		if (query) await prime(path);
		const response = await read(server.httpUrl + path, { headers: { ...(coding ? { 'accept-encoding': coding } : {}), ...extra } });
		expect(response.headers['transfer-encoding']).toBeUndefined();
		expect(Number(response.headers['content-length'])).toBe(response.body.length);
		expect(response.headers['content-encoding']).toBe(coding);
		const body = coding ? gunzipSync(response.body) : response.body;
		expect(body.toString()).toBe('Grüße '.repeat(400));
	});
	/** The body `shape=ready` produces. */
	const readyBody = (count, size) => Buffer.concat(Array.from({ length: count }, (_, i) => Buffer.alloc(size, 97 + i % 26)));
	it.each([
		['TeXt/PLAIN', 4096, 'gzip'],
		['Application/Json  ; profile="Sample"', 65536, 'gzip'],
		['Application/Octet-Stream', 4096, undefined]
	])('negotiates compression for %s without modifying the header', async (type, size, coding) => {
		const path = '/body-chunks?shape=ready&count=2&size=' + size + '&type=' + encodeURIComponent(type);
		const response = await read(server.httpUrl + path, { method: 'POST', headers: { 'accept-encoding': 'gzip' } });
		expect(response.status).toBe(200);
		expect(response.headers['content-type']).toBe(type);
		expect(response.headers['content-encoding']).toBe(coding);
		expect((coding ? gunzipSync(response.body) : response.body).equals(readyBody(2, size))).toBe(true);
	});

	const COOKIE = { headers: { cookie: 'session=test' } };
	it.each([['post', { method: 'POST' }], ['credentialed', COOKIE]])('sends a body of ready chunks complete to a %s request', async (lane, options) => {
		for (const [count, size] of [[2, 600], [3000, 7], [40, 4096], [10, 102400], [1024, 1024]]) {
			for (const gzip of [false, true]) {
				const headers = { .../** @type {any} */ (options).headers, ...(gzip ? { 'accept-encoding': 'gzip' } : {}) };
				const response = await read(server.httpUrl + `/body-chunks?shape=ready&count=${count}&size=${size}`, { ...options, headers });
				const name = `${count} x ${size}, gzip ${gzip}`;
				expect(response.status, name).toBe(200);
				expect(response.headers['transfer-encoding'], name).toBeUndefined();
				expect(Number(response.headers['content-length']), name).toBe(response.body.length);
				const coding = response.headers['content-encoding'];
				expect(coding, name).toBe(gzip && lane === 'post' ? 'gzip' : undefined);
				expect((coding ? gunzipSync(response.body) : response.body).equals(readyBody(count, size)), name).toBe(true);
			}
		}
	});
	it('streams a ready body over the limit and keeps its bytes in order', async () => {
		for (const [count, size] of [[1025, 1024], [30, 102400], [3, 700000], [200000, 6]]) {
			const response = await read(server.httpUrl + `/body-chunks?shape=ready&count=${count}&size=${size}`, { method: 'POST', deadline: 25_000, headers: { 'accept-encoding': 'gzip' } });
			expect(response.headers['transfer-encoding'], `${count} x ${size}`).toBe('chunked');
			expect(response.headers['content-encoding']).toBeUndefined();
			expect(response.body.equals(readyBody(count, size)), `${count} x ${size}`).toBe(true);
		}
	}, 30_000); // 200,000 chunks take more than 3 s on a busy machine under coverage
	it('answers 500 for a refused chunk behind ready ones', async () => {
		const agent = new Agent({ keepAlive: true, maxSockets: 1 });
		try {
			const response = await read(server.httpUrl + '/body-chunks?shape=ready&count=5&size=10&end=bad', { method: 'POST', agent });
			expect(response.status).toBe(500);
			expect(response.body.toString()).not.toContain('aaaa');
			expect((await read(server.httpUrl + '/body-chunks?shape=bytes', { agent })).status).toBe(200);
		} finally { agent.destroy(); }
	});
	it.each(['text/event-stream', 'text/plain'])('sends ready chunks of an open %s body at once and cancels it with the client', async type => {
		const stats = async () => (await read(server.httpUrl + '/body-chunks?shape=stats')).body.toString();
		const before = JSON.parse(await stats()).cancelled;
		const req = request(server.httpUrl + '/body-chunks?shape=ready&count=20&size=10&end=open&type=' + type, { method: 'POST' });
		const response = await new Promise((resolve, reject) => { req.on('response', resolve); req.on('error', reject); req.end(); });
		let got = 0;
		for await (const chunk of response) if ((got += chunk.length) === 200) break;
		expect(got).toBe(200);
		expect(response.headers['transfer-encoding']).toBe('chunked');
		req.destroy();
		await expect.poll(async () => JSON.parse(await stats()).cancelled).toBe(before + 1);
	});
	it('counts UTF-8 string bytes toward the sharing cap', async () => {
		// 40 ready chunks of 8192 characters are 640 KiB as UTF-8 but 320 K
		// characters: counted in bytes the body passes the 512 KiB cap, is
		// never a complete public answer, and two concurrent requests render
		// twice; counted in characters the first would be shared.
		const path = '/body-chunks?shape=large&defer=1&public=1';
		await prime(path);
		const before = await (await fetch(server.httpUrl + '/body-chunks?shape=stats')).json();
		const responses = await Promise.all([read(server.httpUrl + path), read(server.httpUrl + path)]);
		const expected = Buffer.from('ü'.repeat(8192 * 40));
		for (const response of responses) {
			expect(response.status).toBe(200);
			expect(response.body.length).toBe(expected.length);
			expect(response.body.equals(expected), 'the full body, byte for byte').toBe(true);
		}
		const after = await (await fetch(server.httpUrl + '/body-chunks?shape=stats')).json();
		expect(after.renders).toBe(before.renders + 2);
	});
});
