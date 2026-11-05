import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer, request } from 'node:http';
import { connect } from 'node:http2';
import { randomUUID } from 'node:crypto';
import { authenticate } from './fixture/src/hooks.ws.body-budget.js';
import { bootViteDev } from './helpers/vite-dev.js';
import { hasUWS, startRealRuntime } from './helpers/real-runtime.js';
import * as devRuntime from '../src/runtime/runtime.js';
import { authRequestBody } from '../src/vite-request-body.js';

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(predicate) {
	const deadline = Date.now() + 3000;
	while (!predicate()) {
		if (Date.now() >= deadline) throw new Error('Authentication body did not reach its gate');
		await pause(5);
	}
}

function upload(port, path, h2) {
	let status = null;
	let error = null;
	let complete = false;
	const chunks = [];
	let client;
	let input;
	if (h2) {
		client = connect(`http://127.0.0.1:${port}`);
		client.on('error', value => { error = value; });
		input = client.request({ ':method': 'POST', ':path': path, 'x-requested-with': 'XMLHttpRequest' });
		input.on('response', headers => { status = Number(headers[':status']); });
		input.on('data', chunk => chunks.push(chunk));
		input.on('end', () => { complete = true; });
	} else {
		input = request({ host: '127.0.0.1', port, path, method: 'POST', headers: {
			'x-requested-with': 'XMLHttpRequest', 'transfer-encoding': 'chunked'
		} }, response => {
			status = response.statusCode;
			response.on('data', chunk => chunks.push(chunk));
			response.on('end', () => { complete = true; });
			response.on('error', value => { error = value; });
		});
		input.flushHeaders();
	}
	input.on('error', value => { error = value; });
	return { input, get status() { return status; }, get error() { return error; },
		get complete() { return complete; }, get body() { return Buffer.concat(chunks); },
		close() { input.destroy(); client?.destroy(); } };
}

const surfaces = [
	...(hasUWS ? [{ name: 'native', boot: async () => {
		const server = await startRealRuntime({ variant: 'authbodytiming' });
		const runtime = await import('./fixture/build-auth-body-timing/runtime.js');
		return { port: server.port, close: () => server.stop(), runtime };
	} }] : []),
	...[false, true].map(h2 => ({ name: h2 ? 'Vite HTTP/2' : 'Vite HTTP/1.1', h2, boot: async () => {
		const server = await bootViteDev({ h2, handler: { authenticate }, pluginOptions: { allowedOrigins: '*' } });
		return { port: h2 ? server.h2Port : server.port, close: server.close, runtime: devRuntime };
	} }))
];

for (const surface of surfaces) describe(`authentication body arrival on ${surface.name}`, () => {
	let server;
	beforeAll(async () => { server = await surface.boot(); }, 120000);
	afterAll(async () => { await server?.close(); });

	async function heldHook(run, read = false) {
		const id = randomUUID();
		const timers = new Set();
		server.runtime.setRuntimeEnv({ timers: {
			set(callback, delay, ...args) {
				if (delay !== 10000) return setTimeout(callback, delay, ...args);
				const timer = { fire() { timers.delete(timer); callback(...args); }, unref() {} };
				timers.add(timer);
				return timer;
			},
			clear(timer) { if (!timers.delete(timer)) clearTimeout(timer); }
		} });
		const mode = read === true ? '&read' : typeof read === 'string' ? '&' + read : '';
		const exchange = upload(server.port, '/__ws/auth?hold&id=' + id + mode, surface.h2);
		let hook;
		try {
			await until(() => globalThis.__bodyBudgetRequests?.has(id));
			hook = globalThis.__bodyBudgetRequests.get(id);
			await run(exchange, hook, timers);
		} finally {
			hook?.release();
			exchange.close();
			// A native paused socket observes disconnect only once it polls again.
			for (const timer of [...timers]) timer.fire();
			await pause(20);
			server.runtime.resetRuntimeEnv();
			globalThis.__bodyBudgetRequests?.delete(id);
		}
	}

	it('refuses an ignored oversized body before the hook finishes', async () => {
		await heldHook(async (exchange, hook) => {
			exchange.input.end(Buffer.alloc(70 * 1024));
			await until(() => exchange.status !== null);
			expect(exchange.status).toBe(413);
			expect(hook.answered).toBe(false);
		});
	});

	it('counts bytes behind a full unread queue when its pause limit expires', async () => {
		await heldHook(async (exchange, hook, timers) => {
			exchange.input.write(Buffer.alloc(64 * 1024));
			await until(() => timers.size === 1);
			exchange.input.end(Buffer.alloc(6 * 1024));
			await pause(20);
			expect(exchange.status).toBe(null);
			[...timers][0].fire();
			await until(() => exchange.status !== null);
			expect(exchange.status).toBe(413);
			expect(hook.answered).toBe(false);
			expect(timers.size).toBe(0);
		});
	});

	it('keeps an accepted unread body until the hook returns', async () => {
		await heldHook(async (exchange, hook, timers) => {
			exchange.input.end(Buffer.alloc(32 * 1024));
			await pause(20);
			expect(exchange.status).toBe(null);
			expect(timers.size).toBe(0);
			hook.release();
			await until(() => exchange.status !== null);
			expect(exchange.status).toBe(200);
			expect(exchange.error).toBe(null);
		});
	});

	it('clears a full-queue pause when the hook returns before the body ends', async () => {
		await heldHook(async (exchange, hook, timers) => {
			exchange.input.write(Buffer.alloc(64 * 1024));
			await until(() => timers.size === 1);
			const limit = [...timers][0];
			hook.release();
			await until(() => !timers.has(limit));
			// The answer waits for the rest of the body, read and discarded.
			await pause(20);
			expect(exchange.status).toBe(null);
			exchange.input.end();
			await until(() => exchange.status !== null);
			expect(exchange.status).toBe(200);
			expect(timers.size).toBe(0);
		});
	});

	it('delivers every queued byte when the hook reads after the body ends', async () => {
		await heldHook(async (exchange, hook) => {
			const bytes = Buffer.from(Array.from({ length: 48 * 1024 }, (_, i) => i % 251));
			for (let start = 0; start < bytes.length; start += 8 * 1024) {
				exchange.input.write(bytes.subarray(start, start + 8 * 1024));
				await pause(5);
			}
			exchange.input.end();
			await pause(20);
			hook.release();
			await until(() => exchange.complete);
			expect(exchange.status).toBe(200);
			expect(exchange.body).toEqual(bytes);
		}, true);
	});

	it('resumes a full queue when its consumer reads, without waiting for the pause timer', async () => {
		await heldHook(async (exchange, hook, timers) => {
			const bytes = Buffer.from(Array.from({ length: 64 * 1024 }, (_, i) => i % 251));
			exchange.input.write(bytes);
			await until(() => timers.size === 1);
			hook.release();
			exchange.input.end();
			await until(() => exchange.complete);
			expect(exchange.status).toBe(200);
			expect(exchange.body).toEqual(bytes);
			expect(timers.size).toBe(0);
		}, true);
	});

	it('preserves a completed remainder for a reader that drains after the response', async () => {
		await heldHook(async (exchange, hook) => {
			hook.release();
			await until(() => typeof hook.read === 'function');
			const bytes = Buffer.from(Array.from({ length: 48 * 1024 }, (_, i) => i % 251));
			exchange.input.end(bytes);
			await until(() => exchange.complete);
			await pause(20);
			expect(exchange.status).toBe(200);
			expect(await hook.read()).toEqual(bytes);
		}, 'late-read');
	});
});

describe('auth body retention after its answer is decided', () => {
	it('lets a real HTTP writer drain a complete body before release', async () => {
		const server = createServer(async (req, res) => {
			const input = authRequestBody(req, 64 * 1024, {
				refuse(close) { res.writeHead(413, close ? { connection: 'close' } : {}); res.end(); },
				close() { res.destroy(); }
			});
			const reader = input.body.getReader();
			try {
				await input.answer(false);
				// The final input has arrived; a retained reader can drain it
				// after this turn while the response is still being prepared.
				await new Promise(resolve => setImmediate(resolve));
				const chunks = [];
				for (;;) {
					const { done, value } = await reader.read();
					if (done) break;
					chunks.push(value);
				}
				res.end(Buffer.concat(chunks));
			} catch (error) {
				res.writeHead(500);
				res.end(error.message);
			} finally { input.release(); }
		});
		await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
		const exchange = upload(server.address().port, '/', false);
		try {
			const bytes = Buffer.from(Array.from({ length: 48 * 1024 }, (_, i) => i % 251));
			exchange.input.end(bytes);
			await until(() => exchange.complete);
			expect(exchange.status).toBe(200);
			expect(exchange.body).toEqual(bytes);
		} finally {
			exchange.close();
			await new Promise(resolve => server.close(resolve));
		}
	});
});
