// The app `open` and `close` hooks run inside the exception boundary on the two
// in-process surfaces, createTestServer and the dev server, the way they do on
// the built runtime (test/error-registry-hook-crash.test.js drives that one,
// `drain` included).
//
// A throw that escaped either surface lands in this process as an unhandled
// error and fails the run. The assertions are what the failing client sees,
// the indexed console line, and the next connection still being served.

import { describe, it, expect, vi, afterEach } from 'vitest';
import { createServer } from 'node:http';
import { WebSocket } from 'ws';
import { parseDiagnostic, setOperationalEventSink } from '../src/runtime/diagnostic.js';
import { runDrainHook } from '../src/runtime/utils/hook-boundary.js';
import { hasUWS } from './helpers/real-runtime.js';

/** Teardown registered by whichever surface a case booted. */
let teardown = [];

afterEach(async () => {
	setOperationalEventSink(null);
	for (const fn of teardown.reverse()) {
		try { await fn(); } catch { /* already down */ }
	}
	teardown = [];
	vi.restoreAllMocks();
});

/**
 * The app handler every surface is given. `mode` selects the failure for the
 * NEXT connection; a connection opened with both fields null is the healthy
 * control.
 * @param {{ open: string | null, close: string | null }} mode
 * @param {{ platform?: any }} seen
 */
function lifecycleHandler(mode, seen) {
	return {
		open(ws, { platform }) {
			seen.platform = platform;
			const lane = mode.open;
			ws.getUserData().closeLane = mode.close;
			if (lane === 'throws') throw new Error('__OPEN_THROWS__');
			if (lane === 'rejects') return Promise.reject(new Error('__OPEN_REJECTS__'));
			return undefined;
		},
		close(ws) {
			seen.closes = (seen.closes ?? 0) + 1;
			const lane = ws.getUserData().closeLane;
			if (lane === 'throws') throw new Error('__CLOSE_THROWS__');
			if (lane === 'rejects') return Promise.reject(new Error('__CLOSE_REJECTS__'));
			return undefined;
		}
	};
}

async function bootTesting(handler) {
	const { createTestServer } = await import('../src/testing.js');
	const server = await createTestServer({ handler });
	teardown.push(() => server.close());
	return server.wsUrl;
}

async function bootDev(handler) {
	const mod = await import('../src/vite.js');
	const plugin = mod.default({ allowedOrigins: '*', handler: '/virtual-ws-handler' });
	const httpServer = createServer();
	await new Promise((r) => httpServer.listen(0, '127.0.0.1', r));
	teardown.push(() => new Promise((r) => httpServer.close(() => r(undefined))));
	await plugin.configureServer({
		httpServer,
		middlewares: { stack: [], use() {} },
		config: { root: process.cwd(), logger: { warn() {}, info() {}, error() {} }, server: {} },
		async ssrLoadModule() { return { default: handler, ...handler }; }
	});
	return `ws://127.0.0.1:${httpServer.address().port}/ws`;
}

/**
 * A client whose close is observed from before the handshake, since a failing
 * open hook closes the connection inside the callback that accepted it.
 * @param {string} url
 */
async function client(url) {
	const ws = new WebSocket(url);
	ws.on('error', () => {});
	const frames = [];
	ws.on('message', (d) => frames.push(d.toString()));
	const closed = new Promise((resolve) => {
		ws.on('close', (code, reason) => resolve({ code, reason: reason.toString() }));
	});
	await new Promise((resolve, reject) => {
		ws.once('open', resolve);
		ws.once('unexpected-response', () => reject(new Error('upgrade refused')));
		ws.once('close', () => reject(new Error('closed before open')));
	});
	teardown.push(() => ws.terminate());
	return { ws, frames, closed };
}

/** @param {Promise<any>} p @param {number} ms */
function within(p, ms) {
	return Promise.race([p, new Promise((resolve) => setTimeout(() => resolve(null), ms))]);
}

function expectSafeHookLine(line, id) {
	expect(line).toHaveLength(1);
	const parsed = parseDiagnostic(line[0]);
	expect(parsed?.format).toBe('canonical');
	expect(parsed.record.attributes).toEqual({ errorId: id });
	expect(line[0]).not.toMatch(/__(?:OPEN|DRAIN|CLOSE|MESSAGE)|private-hook-property|private-hook-stack/);
	return parsed.record;
}

/** @param {import('vitest').MockInstance} spy @param {string} id */
async function consoleLine(spy, id, ms = 2000) {
	const deadline = Date.now() + ms;
	for (;;) {
		const hit = spy.mock.calls.find((c) => parseDiagnostic(c[0])?.record.attributes?.errorId === id);
		if (hit || Date.now() >= deadline) return hit ?? null;
		await new Promise((r) => setTimeout(r, 10));
	}
}

/** @param {() => boolean} predicate */
async function until(predicate, ms = 2000) {
	const deadline = Date.now() + ms;
	while (!predicate() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
	return predicate();
}

async function servesNewConnection(url, mode) {
	mode.open = null;
	mode.close = null;
	const fresh = await client(url);
	const welcomed = await until(() => fresh.frames.some((f) => f.includes('"welcome"')));
	expect(welcomed, 'a new connection is admitted and welcomed').toBe(true);
}

const SURFACES = [
	...(hasUWS ? [{ label: 'createTestServer', boot: bootTesting }] : []),
	{ label: 'dev server', boot: bootDev }
];

describe.each(SURFACES)('lifecycle hook boundary on $label', ({ boot }) => {
	for (const [lane, loggerThrows] of ['throws', 'rejects'].flatMap(lane => [false, true].map(loggerThrows => [lane, loggerThrows]))) {
		it(`an open hook that ${lane} closes that connection 1011 and the next one is served (logger throws: ${loggerThrows})`, async () => {
			const error = vi.spyOn(console, 'error').mockImplementation(() => { if (loggerThrows) throw new Error('logger unavailable'); });
			const mode = { open: lane, close: null };
			const seen = {};
			const url = await boot(lifecycleHandler(mode, seen));
			const failing = await client(url);
			const closed = await within(failing.closed, 2000);
			expect(closed, 'the failing connection is closed, not left open').toBeTruthy();
			expect(closed.code).toBe(1011);
			expect(closed.reason).toBe('Open handler error');
			const line = await consoleLine(error, 'ADAPTER-ERR-OPEN-HOOK');
			expect(line, 'the indexed line is printed').toBeTruthy();
			expectSafeHookLine(line, 'ADAPTER-ERR-OPEN-HOOK');
			expect(line[0]).not.toMatch(/__OPEN_(?:THROWS|REJECTS)__/);
			expect(await until(() => seen.closes === 1), 'the close hook ran for the failed connection').toBe(true);
			await servesNewConnection(url, mode);
		});

		it(`a close hook that ${lane} is logged, the connection is released, and the next one is served (logger throws: ${loggerThrows})`, async () => {
			const error = vi.spyOn(console, 'error').mockImplementation(() => { if (loggerThrows) throw new Error('logger unavailable'); });
			const mode = { open: null, close: lane };
			const seen = {};
			const url = await boot(lifecycleHandler(mode, seen));
			const leaving = await client(url);
			expect(await until(() => seen.platform?.connections === 1)).toBe(true);
			leaving.ws.close(1000);
			const line = await consoleLine(error, 'ADAPTER-ERR-CLOSE-HOOK');
			expect(line, 'the indexed line is printed').toBeTruthy();
			expectSafeHookLine(line, 'ADAPTER-ERR-CLOSE-HOOK');
			expect(line[0]).not.toMatch(/__CLOSE_(?:THROWS|REJECTS)__/);
			// The surface's own teardown after the hook still ran: the closed
			// connection left the live set.
			expect(await until(() => seen.platform.connections === 0), 'the connection is released').toBe(true);
			await servesNewConnection(url, mode);
		});
	}

	it.each(['open', 'message', 'subscribe', 'subscribeBatch', 'unsubscribe', 'resume', 'close', 'upgrade', 'rejected message'])('prints what the %s hook threw, with its stack, after the diagnostic line', async (name) => {
		const thrown = new Error('__THROWN_BY_HOOK__');
		const hook = name.split(' ').at(-1);
		const error = vi.spyOn(console, 'error').mockImplementation(() => {});
		const url = await boot({ [hook]: name === hook ? () => { throw thrown; } : () => Promise.reject(thrown) });
		const c = await client(url).catch(() => null);
		c?.ws.send(JSON.stringify(hook === 'subscribeBatch' ? { type: 'subscribe-batch', topics: ['a', 'b'], ref: 1 } : { type: 'subscribe', topic: 'a', ref: 1 }));
		c?.ws.send(JSON.stringify({ type: 'resume', sessionId: 's1', lastSeenSeqs: { a: 1 } }));
		await new Promise((r) => setTimeout(r, 20));
		c?.ws.send(JSON.stringify({ type: 'unsubscribe', topic: 'a' }));
		c?.ws.send('an app message');
		if (hook === 'close') c.ws.close(1000);
		expect(await until(() => error.mock.calls.some((call) => call.at(-1) === thrown)), 'the error itself is printed').toBe(true);
		const calls = error.mock.calls.map((call) => call.at(-1));
		expect(parseDiagnostic(calls[calls.indexOf(thrown) - 1])?.format).toBe('canonical');
		expect(calls.filter((value) => value === thrown)).toHaveLength(calls.filter((value) => parseDiagnostic(value)).length);
	});

	it('prints what a drain hook threw', async () => {
		await boot({});
		const thrown = new Error('__THROWN_BY_HOOK__');
		const error = vi.spyOn(console, 'error').mockImplementation(() => {});
		runDrainHook({ drain() { throw thrown; } }, { end() {} }, {});
		expect(error.mock.calls.map((call) => call.at(-1))).toEqual([expect.stringContaining('ADAPTER-ERR-DRAIN-HOOK'), thrown]);
	});

	it('a healthy open and close print nothing', async () => {
		const error = vi.spyOn(console, 'error').mockImplementation(() => {});
		const mode = { open: null, close: null };
		const url = await boot(lifecycleHandler(mode, {}));
		const c = await client(url);
		expect(await until(() => c.frames.some((f) => f.includes('"welcome"')))).toBe(true);
		c.ws.close(1000);
		expect(await within(c.closed, 2000)).toBeTruthy();
		await new Promise((r) => setTimeout(r, 50));
		const lines = error.mock.calls.filter((c) => /^ws\.(open|close)-hook\.threw$/.test(parseDiagnostic(c[0])?.record.event ?? ''));
		expect(lines).toHaveLength(0);
	});

	it('reports throwing subscribe and resume hooks through the same bounded diagnostic path', async () => {
		const error = vi.spyOn(console, 'error').mockImplementation(() => {});
		const url = await boot({
			subscribe(_ws, topic) {
				if (topic === 'fail:sub') {
					throw Object.assign(new Error('__SUBSCRIBE_PRIVATE__'), { code: 'E_SUB', privateMarker: 'secret-sub-prop' });
				}
				return true;
			},
			resume() {
				throw Object.assign(new Error('__RESUME_PRIVATE__'), { code: 'E_RES', privateMarker: 'secret-res-prop' });
			}
		});
		const c = await client(url);
		expect(await until(() => c.frames.some((f) => f.includes('"welcome"')))).toBe(true);

		// Default console omits raw error text for subscribe and resume hooks.
		c.ws.send(JSON.stringify({ type: 'subscribe', topic: 'fail:sub', ref: 1 }));
		expect(await until(() => c.frames.some((f) => f.includes('"INTERNAL_ERROR"') && f.includes('"ref":1')))).toBe(true);
		const subLine = await consoleLine(error, 'ADAPTER-ERR-SUBSCRIBE-HOOK');
		expect(subLine).toBeTruthy();
		expectSafeHookLine(subLine, 'ADAPTER-ERR-SUBSCRIBE-HOOK');
		expect(subLine[0]).not.toMatch(/__SUBSCRIBE_PRIVATE__|secret-sub-prop/);

		c.ws.send(JSON.stringify({ type: 'subscribe', topic: 'ok:room', ref: 2 }));
		expect(await until(() => c.frames.some((f) => f.includes('"subscribed"') && f.includes('"ref":2')))).toBe(true);
		c.ws.send(JSON.stringify({ type: 'resume', sessionId: 's1', lastSeenSeqs: { 'ok:room': 1 } }));
		expect(await until(() => c.frames.some((f) => f.includes('"resumed"')))).toBe(true);
		const resLine = await consoleLine(error, 'ADAPTER-ERR-RESUME-HOOK');
		expect(resLine).toBeTruthy();
		expectSafeHookLine(resLine, 'ADAPTER-ERR-RESUME-HOOK');
		expect(resLine[0]).not.toMatch(/__RESUME_PRIVATE__|secret-res-prop/);

		// Configured sink receives bounded error projections without arbitrary properties.
		const sinkEvents = [];
		setOperationalEventSink((record) => { sinkEvents.push(record); });
		c.ws.send(JSON.stringify({ type: 'subscribe', topic: 'fail:sub', ref: 3 }));
		expect(await until(() => sinkEvents.some((r) => r.event === 'subscribe.hook-failed'))).toBe(true);
		const subEvent = sinkEvents.find((r) => r.event === 'subscribe.hook-failed');
		expect(subEvent.attributes).toEqual({
			errorId: 'ADAPTER-ERR-SUBSCRIBE-HOOK',
			error: { name: 'Error', code: 'E_SUB', message: '__SUBSCRIBE_PRIVATE__' }
		});
		expect(JSON.stringify(subEvent)).not.toContain('secret-sub-prop');

		c.ws.send(JSON.stringify({ type: 'resume', sessionId: 's1', lastSeenSeqs: { 'ok:room': 1 } }));
		expect(await until(() => sinkEvents.some((r) => r.event === 'resume.hook-failed'))).toBe(true);
		const resEvent = sinkEvents.find((r) => r.event === 'resume.hook-failed');
		expect(resEvent.attributes).toEqual({
			errorId: 'ADAPTER-ERR-RESUME-HOOK',
			error: { name: 'Error', code: 'E_RES', message: '__RESUME_PRIVATE__' }
		});
		expect(JSON.stringify(resEvent)).not.toContain('secret-res-prop');
	});

	it('reports subscribeBatch throw and result-read failures through the same bounded diagnostic path', async () => {
		const error = vi.spyOn(console, 'error').mockImplementation(() => {});
		const url = await boot({
			subscribeBatch(_ws, topics) {
				if (topics.includes('fail:throw')) {
					throw Object.assign(new Error('__SUB_BATCH_PRIVATE__'), { code: 'E_SB', privateMarker: 'secret-sb-prop' });
				}
				if (topics.includes('fail:getter')) {
					return {
						get 'fail:getter'() {
							throw Object.assign(new Error('__SUB_RESULT_PRIVATE__'), { code: 'E_SR', privateMarker: 'secret-sr-prop' });
						}
					};
				}
				return {};
			}
		});
		const c = await client(url);
		expect(await until(() => c.frames.some((f) => f.includes('"welcome"')))).toBe(true);

		// Default console prints only the stable errorId for both failure paths.
		c.ws.send(JSON.stringify({ type: 'subscribe-batch', topics: ['fail:throw'], ref: 10 }));
		expect(await until(() => c.frames.some((f) => f.includes('"INTERNAL_ERROR"') && f.includes('"ref":10')))).toBe(true);
		const hookLine = await consoleLine(error, 'ADAPTER-ERR-SUBSCRIBE-BATCH-HOOK');
		expect(hookLine).toBeTruthy();
		expectSafeHookLine(hookLine, 'ADAPTER-ERR-SUBSCRIBE-BATCH-HOOK');
		expect(hookLine[0]).not.toMatch(/__SUB_BATCH_PRIVATE__|secret-sb-prop/);

		c.ws.send(JSON.stringify({ type: 'subscribe-batch', topics: ['fail:getter'], ref: 11 }));
		expect(await until(() => c.frames.some((f) => f.includes('"INTERNAL_ERROR"') && f.includes('"ref":11')))).toBe(true);
		const resultLine = await consoleLine(error, 'ADAPTER-ERR-SUBSCRIBE-BATCH-RESULT');
		expect(resultLine).toBeTruthy();
		expectSafeHookLine(resultLine, 'ADAPTER-ERR-SUBSCRIBE-BATCH-RESULT');
		expect(resultLine[0]).not.toMatch(/__SUB_RESULT_PRIVATE__|secret-sr-prop/);

		// Configured sink receives bounded error details without arbitrary properties.
		const sinkEvents = [];
		setOperationalEventSink((record) => { sinkEvents.push(record); });
		c.ws.send(JSON.stringify({ type: 'subscribe-batch', topics: ['fail:throw'], ref: 12 }));
		expect(await until(() => sinkEvents.some((r) => r.event === 'subscribe.batch-hook-failed'))).toBe(true);
		const hookEvent = sinkEvents.find((r) => r.event === 'subscribe.batch-hook-failed');
		expect(hookEvent.attributes).toEqual({
			errorId: 'ADAPTER-ERR-SUBSCRIBE-BATCH-HOOK',
			error: { name: 'Error', code: 'E_SB', message: '__SUB_BATCH_PRIVATE__' }
		});
		expect(JSON.stringify(hookEvent)).not.toContain('secret-sb-prop');

		c.ws.send(JSON.stringify({ type: 'subscribe-batch', topics: ['fail:getter'], ref: 13 }));
		expect(await until(() => sinkEvents.some((r) => r.event === 'subscribe.batch-result-read-failed'))).toBe(true);
		const resultEvent = sinkEvents.find((r) => r.event === 'subscribe.batch-result-read-failed');
		expect(resultEvent.attributes).toEqual({
			errorId: 'ADAPTER-ERR-SUBSCRIBE-BATCH-RESULT',
			error: { name: 'Error', code: 'E_SR', message: '__SUB_RESULT_PRIVATE__' }
		});
		expect(JSON.stringify(resultEvent)).not.toContain('secret-sr-prop');
	});
});
