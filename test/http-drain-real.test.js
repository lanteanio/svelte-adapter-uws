import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { Agent, request } from 'node:http';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { hasUWS, startRealRuntime } from './helpers/real-runtime.js';

const digest = data => createHash('sha256').update(data).digest('hex');

async function body(response) {
	const chunks = [];
	for await (const chunk of response) chunks.push(chunk);
	return Buffer.concat(chunks);
}

const describeUWS = hasUWS ? describe.sequential : describe.skip;
describeUWS('HTTP during graceful shutdown', () => {
	let server, counters, agent, dir, data;

	beforeAll(async () => {
		server = await startRealRuntime({ variant: 'hookcrash' });
		({ counters } = await import(new URL('./fixture/build-hook-crash/handler/state.js', import.meta.url).href));
		agent = new Agent({ keepAlive: true });
		dir = mkdtempSync(join(tmpdir(), 'uws-drain-'));
		data = Buffer.alloc(12 * 1024 * 1024 + 7, '0123456789abcdef');
		writeFileSync(join(dir, 'large.bin'), data);
		writeFileSync(join(dir, 'small.txt'), 'small');
		const { cacheDir } = await import(new URL('./fixture/build-hook-crash/handler/static-assets.js', import.meta.url).href);
		cacheDir(dir, '/drain', false, { Connection: 'keep-alive' });
	}, 400000);

	afterAll(async () => {
		agent?.destroy();
		await server?.stop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	});

	function open(path, method = 'GET', headers = {}) {
		const req = request(server.httpUrl + path, { method, agent, headers });
		req.on('error', () => {}); // connections deliberately cut short below
		return req;
	}

	async function send(path, method, headers) {
		const req = open(path, method, headers);
		req.end();
		const [response] = await once(req, 'response');
		return response;
	}

	function observeDrain() {
		let settled = false;
		const done = server.handler.drain().then(() => { settled = true; });
		return { done, settled: () => settled };
	}

	it('chooses the close policy at first write and never injects headers into a started stream', async () => {
		const ready = await send('/readyz');
		expect(ready.headers.connection).not.toBe('close');
		expect((await body(ready)).toString()).toBe('ready');
		const normal = await send('/drain/small.txt');
		expect(normal.headersDistinct.connection).toEqual(['keep-alive']);
		expect((await body(normal)).toString()).toBe('small');
		const path = '/response-stream?id=drain-started';
		const started = await send(path);
		const closing = open('/__ws/auth', 'PUT', { 'content-length': '2', connection: 'close' });
		closing.write('a');
		await expect.poll(() => counters.inflightRequests).toBe(2);
		const delayed = send('/response-stream?id=drain-delayed&mode=never-first');
		await expect.poll(async () => {
			const status = await send('/response-stream?id=drain-delayed&mode=stats');
			return JSON.parse((await body(status)).toString()).started;
		}).toBe(true);
		server.handler.beginDrain();
		closing.end('b');
		const [refused] = await once(closing, 'response');
		await body(await send(path + '&mode=release'));
		expect((await body(started)).toString()).toBe('shell\nresolved\n');
		await body(await send('/response-stream?id=drain-delayed&mode=release'));
		const response = await delayed;
		expect(refused.statusCode).toBe(405);
		expect((await body(refused)).toString()).toBe('Method Not Allowed');
		expect(refused.headersDistinct.connection).toEqual(['close']);
		expect(response.headersDistinct.connection).toEqual(['close']);
		expect((await body(response)).toString()).toBe('resolved\n');
		const stream = await send('/response-stream?id=drain-chunks');
		expect(stream.headersDistinct.connection).toEqual(['close']);
		expect(stream.headers['transfer-encoding']).toBe('chunked');
		await body(await send('/response-stream?id=drain-chunks&mode=release'));
		expect((await body(stream)).toString()).toBe('shell\nresolved\n');
		await server.handler.drain();
	});

	it('closes ordinary replies during the load balancer delay without changing their framing', async () => {
		server.handler.beginDrain();
		const draining = await send('/readyz');
		expect(draining.statusCode).toBe(503);
		expect(draining.headersDistinct.connection).toEqual(['close']);
		expect((await body(draining)).toString()).toBe('draining');
		const drainingHead = await send('/readyz', 'HEAD');
		expect(drainingHead.statusCode).toBe(503);
		expect(drainingHead.headers['content-length']).toBe('8');
		expect(await body(drainingHead)).toHaveLength(0);
		for (const answer of [draining, drainingHead]) expect(answer.headers['cache-control']).toBe('no-store');
		const closing = await send('/healthz', 'GET', { connection: 'close' });
		expect(closing.headersDistinct.connection).toEqual(['close']);
		expect((await body(closing)).toString()).toBe('OK');
		const head = await send('/healthz', 'HEAD');
		expect(head.statusCode).toBe(200);
		expect(head.headersDistinct.connection).toEqual(['close']);
		expect(head.headers['content-length']).toBe('2');
		expect(await body(head)).toHaveLength(0);
		const empty = await send('/__ws/auth', 'PUT', { 'content-length': '0' });
		expect(empty.statusCode).toBe(405);
		expect(empty.headersDistinct.connection).toEqual(['close']);
		await body(empty);
		const noContent = await send('/__realtime/empty');
		expect(noContent.statusCode).toBe(204);
		expect(noContent.headersDistinct.connection).toEqual(['close']);
		expect(noContent.headers['content-length']).toBeUndefined();
		await body(noContent);
		await server.handler.drain();
	});

	it('ends a keep-alive socket at the server after the readiness reply', async () => {
		server.handler.beginDrain();
		const socket = connect(server.port, '127.0.0.1');
		try {
			let reply = '';
			socket.setEncoding('latin1');
			socket.on('data', chunk => { reply += chunk; });
			socket.write('GET /readyz HTTP/1.1\r\nHost: localhost\r\nConnection: keep-alive\r\n\r\n');
			await once(socket, 'end');
			expect(reply).toMatch(/\r\nconnection: close\r\n/i);
			expect(reply.endsWith('\r\n\r\ndraining')).toBe(true);
		} finally {
			socket.destroy();
		}
	});

	it('waits for deferred replies and releases each disconnect once, excluding admin work', async () => {
		const hold = open('/__realtime/stream/http-drain');
		hold.end();
		await expect.poll(() => globalThis.__adminStreams?.get('http-drain')?.started).toBe(true);
		const first = open('/__ws/auth', 'PUT');
		first.write('partial');
		const second = open('/__ws/auth', 'PUT', { 'content-length': '2' });
		second.write('a');
		await expect.poll(() => counters.inflightRequests).toBe(3);
		server.handler.beginDrain();
		const waiting = observeDrain();
		const other = observeDrain();
		second.destroy();
		await expect.poll(() => counters.inflightRequests).toBe(2);
		expect(waiting.settled()).toBe(false);
		first.end();
		const [response] = await once(first, 'response');
		expect(response.statusCode).toBe(405);
		expect((await body(response)).toString()).toBe('Method Not Allowed');
		expect(response.headersDistinct.connection).toEqual(['close']);
		await Promise.all([waiting.done, other.done, server.handler.drain()]);
		expect(counters.inflightRequests).toBe(1);
		hold.destroy();
		await expect.poll(() => counters.inflightRequests).toBe(0);
	});

	it('keeps a paused disk download alive after the listener closes', async () => {
		server.handler.beginDrain();
		const download = await send('/drain/large.bin');
		expect(download.headersDistinct.connection).toEqual(['close']);
		download.pause();
		const abandoned = await send('/drain/large.bin');
		abandoned.destroy();
		await expect.poll(() => counters.inflightRequests).toBe(1);
		const small = await send('/drain/small.txt');
		expect((await body(small)).toString()).toBe('small');
		await server.handler.shutdown();
		const waiting = observeDrain();
		await setImmediate();
		expect(counters.inFlightCount).toBe(0);
		expect(waiting.settled()).toBe(false);
		expect(digest(await body(download))).toBe(digest(data));
		await waiting.done;
		expect(small.headersDistinct.connection).toEqual(['close']);
		expect(counters.inflightRequests).toBe(0);
	}, 15000);
});
