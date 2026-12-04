// ADAPTER-ERR-UNSUBSCRIBE-HOOK, driven from the condition it claims.
//
// The `unsubscribe` hook is fire-and-forget: thirty call sites across the
// runtime, the test server and the dev plugin invoke it without awaiting.
// An app that passes an async function anyway hands the runtime a promise
// nobody owns, and its rejection was an unhandled rejection - which under
// Node's default policy ends the worker - while a synchronous throw took the
// message handler down with it. One helper now invokes the hook everywhere:
// it catches a throw, attaches a rejection handler to a returned thenable,
// reports either once, and the socket keeps going.
//
// Three layers, because each proves something the others cannot: the helper
// alone (every return shape, exactly one report), the test server (the
// harness must contain the same failures production does, or a deployment
// rehearsed against it learns the wrong thing), and the built runtime over a
// real socket with the fixture's hook selecting the failure by topic name.

import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { bootViteDev } from './helpers/vite-dev.js';
import { hasUWS, startRealRuntime, connectRealClient } from './helpers/real-runtime.js';
import { ADAPTER_ERROR_IDS, ADAPTER_ERROR_REGISTRY } from '../src/runtime/error-registry.js';
import { privateValueMetadata } from '../src/runtime/utils/observability-privacy.js';
import { parseDiagnostic, setOperationalEventSink } from '../src/runtime/diagnostic.js';
import { runUnsubscribeHook } from '../src/runtime/utils/unsubscribe-hook.js';

const describeUWS = hasUWS ? describe : describe.skip;
const entry = ADAPTER_ERROR_REGISTRY.find((e) => e.id === ADAPTER_ERROR_IDS.UNSUBSCRIBE_HOOK);
const EVENT = 'unsubscribe.hook-failed';

const tick = () => new Promise((resolve) => setTimeout(resolve, 20));

it('prints only the stable unsubscribe hook id on console and failed-sink fallback', () => {
	const log = vi.spyOn(console, 'error').mockImplementation(() => {});
	const invoke = () => runUnsubscribeHook(() => {
		throw Object.assign(new Error('fixture-unsubscribe-message'), { stack: 'fixture-unsubscribe-stack' });
	}, {}, 'fixture-unsubscribe-topic', { platform: { requestId: 'fixture-unsubscribe-request' } });
	try {
		invoke();
		const release = setOperationalEventSink(() => { throw new Error('fixture-sink-failed'); });
		try { invoke(); } finally { release(); }
		const records = log.mock.calls.map(([line]) => parseDiagnostic(line).record).filter((record) => record?.event === EVENT);
		expect(records).toHaveLength(2);
		for (const record of records) {
			expect(record.dataClass).toBe('operational');
			expect(record.attributes).toEqual({ errorId: ADAPTER_ERROR_IDS.UNSUBSCRIBE_HOOK });
		}
		expect(JSON.stringify(log.mock.calls)).not.toContain('fixture-unsubscribe-');
	} finally { log.mockRestore(); }
});

describe('runUnsubscribeHook', () => {
	/** @type {any[]} */
	let events = [];
	/** @type {() => void} */
	let disposeSink;
	beforeAll(() => { disposeSink = setOperationalEventSink((record) => { events.push(record); }); });
	afterAll(() => { disposeSink?.(); });
	afterEach(() => { events = []; });

	const ws = { getUserData: () => ({ [Symbol.for('adapter-uws.ws.platform')]: { requestId: 'req-42' } }) };

	it('the registry entry exists and names its emitter', () => {
		expect(entry).toBeTruthy();
		expect(entry.event).toBe(EVENT);
		expect(entry.emission).toBe('direct');
		expect(entry.sources).toContain('src/runtime/utils/unsubscribe-hook.js');
	});

	it('contains a synchronous throw and reports it once, with the topic and request id', () => {
		expect(() => runUnsubscribeHook(() => { throw new Error('sync boom'); }, ws, 'room:1', { platform: null })).not.toThrow();
		expect(events.filter((r) => r.event === EVENT)).toHaveLength(1);
		const record = events[0];
		expect(record.message).toBe(entry.problemPrefix);
		expect(record.component).toBe('runtime.subscribe');
		expect(record.severity).toBe('error');
		expect(record.attributes.topic).toEqual(privateValueMetadata('room:1', 'topic'));
		expect(JSON.stringify(record)).not.toContain('room:1');
		expect(record.attributes.requestId).toBe('req-42');
		expect(record.attributes.error.message).toBe('sync boom');
	});

	it('contains a rejected promise and reports it once', async () => {
		runUnsubscribeHook(async () => { throw new Error('async boom'); }, ws, 'room:2', { platform: null });
		expect(events).toHaveLength(0);
		await tick();
		const mine = events.filter((r) => r.event === EVENT);
		expect(mine).toHaveLength(1);
		expect(mine[0].attributes.topic).toEqual(privateValueMetadata('room:2', 'topic'));
		expect(JSON.stringify(mine[0])).not.toContain('room:2');
		expect(mine[0].attributes.error.message).toBe('async boom');
	});

	it('takes a thenable that is not a native promise', async () => {
		const thenable = { then(_ok, fail) { setTimeout(() => fail(new Error('thenable boom')), 0); } };
		runUnsubscribeHook(() => thenable, ws, 'room:3', { platform: null });
		await tick();
		expect(events.filter((r) => r.event === EVENT)).toHaveLength(1);
	});

	it('contains a thenable whose then throws synchronously', () => {
		// The one shape that could leave through the seam between the call and
		// the attach: attaching the handler is itself a call into app code.
		const hostile = { then() { throw new Error('then boom'); } };
		expect(() => runUnsubscribeHook(() => hostile, ws, 'room:6', { platform: null })).not.toThrow();
		expect(events.filter((r) => r.event === EVENT)).toHaveLength(1);
		expect(events[0].attributes.error.message).toBe('then boom');
	});

	it('takes a function that carries a then, like any other thenable', async () => {
		const fnThenable = Object.assign(() => {}, { then(_ok, fail) { setTimeout(() => fail(new Error('fn boom')), 0); } });
		runUnsubscribeHook(() => fnThenable, ws, 'room:7', { platform: null });
		await tick();
		expect(events.filter((r) => r.event === EVENT)).toHaveLength(1);
	});

	it('still reports when the platform refuses the request id read', () => {
		const platform = { get requestId() { throw new Error('hostile getter'); } };
		runUnsubscribeHook(() => { throw new Error('with hostile platform'); }, ws, 'room:8', { platform });
		expect(events).toHaveLength(1);
		expect(events[0].attributes.error.message).toBe('with hostile platform');
		expect(events[0].attributes.requestId).toBeUndefined();
	});

	it('reports nothing for a hook that returns, resolves, or is absent', async () => {
		runUnsubscribeHook(() => undefined, ws, 'a', { platform: null });
		runUnsubscribeHook(() => 42, ws, 'b', { platform: null });
		runUnsubscribeHook(async () => {}, ws, 'c', { platform: null });
		runUnsubscribeHook(undefined, ws, 'd', { platform: null });
		runUnsubscribeHook(null, ws, 'e', { platform: null });
		await tick();
		expect(events).toEqual([]);
	});

	it('still reports when the socket is already closed', () => {
		const closed = { getUserData() { throw new Error('Invalid access of closed uWS.WebSocket'); } };
		runUnsubscribeHook(() => { throw new Error('late'); }, closed, 'room:4', { platform: null });
		expect(events).toHaveLength(1);
		expect(events[0].attributes.requestId).toBeUndefined();
		expect(events[0].attributes.topic).toEqual(privateValueMetadata('room:4', 'topic'));
		expect(JSON.stringify(events[0])).not.toContain('room:4');
	});

	it('passes the hook exactly the production arguments', () => {
		/** @type {any[]} */
		let seen = [];
		const ctx = { platform: { marker: true } };
		runUnsubscribeHook((...args) => { seen = args; }, ws, 'room:5', ctx);
		expect(seen[0]).toBe(ws);
		expect(seen[1]).toBe('room:5');
		expect(seen[2]).toBe(ctx);
	});
});

/**
 * A raw ws client over the test server, collecting parsed frames.
 * @param {string} url
 */
async function connectClient(url) {
	const { WebSocket } = await import('ws');
	const socket = new WebSocket(url);
	/** @type {any[]} */
	const frames = [];
	socket.on('message', (data) => { try { frames.push(JSON.parse(data.toString())); } catch { frames.push(data); } });
	await new Promise((resolve, reject) => { socket.once('open', resolve); socket.once('error', reject); });
	return {
		socket,
		frames,
		send(msg) { socket.send(JSON.stringify(msg)); },
		async waitFor(predicate, ms = 1000) {
			const deadline = Date.now() + ms;
			while (Date.now() < deadline) {
				const hit = frames.find(predicate);
				if (hit) return hit;
				await tick();
			}
			return null;
		},
		close() { socket.close(); }
	};
}

describeUWS('ADAPTER-ERR-UNSUBSCRIBE-HOOK on the test server', () => {
	let server;
	let client;
	/** @type {any[]} */
	const events = [];
	/** @type {() => void} */
	let disposeSink;
	let hookCalls = 0;
	/** The request id the hook's own ctx carried, to compare with the record. */
	let ctxRequestId;

	beforeAll(async () => {
		const { createTestServer } = await import('../src/testing.js');
		server = await createTestServer({
			handler: {
				unsubscribe(_ws, topic, { platform }) {
					hookCalls++;
					ctxRequestId = platform?.requestId;
					if (topic.startsWith('unsub-throw:')) throw new Error('harness unsubscribe throw');
					if (topic.startsWith('unsub-reject:')) return Promise.reject(new Error('harness unsubscribe rejection'));
				},
				message(ws, { data, platform }) {
					const msg = JSON.parse(Buffer.from(data).toString());
					if (msg.type === 'revoke') {
						platform.send(ws, 'probe', 'revoked', { topic: msg.topic, removed: platform.unsubscribe(ws, msg.topic) });
					}
				}
			}
		});
		disposeSink = setOperationalEventSink((record) => { events.push(record); });
		client = await connectClient(server.wsUrl);
	});

	afterAll(async () => {
		client?.close();
		disposeSink?.();
		await server?.close();
	});

	it('survives a throwing and a rejecting hook, reporting each once', async () => {
		for (const [topic, ref] of [['unsub-throw:a', 1], ['unsub-reject:b', 2]]) {
			client.send({ type: 'subscribe', topic, ref });
			expect(await client.waitFor((f) => f?.type === 'subscribed' && f.ref === ref), topic + ' subscribed').toBeTruthy();
		}
		const before = events.length;
		const callsBefore = hookCalls;
		client.send({ type: 'unsubscribe', topic: 'unsub-throw:a' });
		client.send({ type: 'unsubscribe', topic: 'unsub-reject:b' });
		// The connection is alive if it still answers a subscribe with an ack.
		client.send({ type: 'subscribe', topic: 'after:ok', ref: 3 });
		expect(await client.waitFor((f) => f?.type === 'subscribed' && f.ref === 3), 'the connection must survive').toBeTruthy();
		await tick();
		expect(hookCalls - callsBefore).toBe(2);
		const mine = events.slice(before).filter((r) => r.event === EVENT);
		expect(mine.map(r => r.attributes.topic.ref).sort()).toEqual(
			['unsub-reject:b', 'unsub-throw:a'].map(topic => privateValueMetadata(topic, 'topic').ref).sort()
		);
		expect(JSON.stringify(mine)).not.toContain('unsub-throw:a');
		expect(JSON.stringify(mine)).not.toContain('unsub-reject:b');
		expect(mine.every((r) => r.message === entry.problemPrefix)).toBe(true);
		// The record names the connection the way the hook's own ctx does.
		expect(mine.every((r) => r.attributes.requestId === ctxRequestId)).toBe(true);
		// The memberships really went: subscribing again is a fresh grant.
		client.send({ type: 'subscribe', topic: 'unsub-throw:a', ref: 4 });
		expect(await client.waitFor((f) => f?.type === 'subscribed' && f.ref === 4)).toBeTruthy();
	});

	it('platform.unsubscribe runs the same contained hook', async () => {
		client.send({ type: 'subscribe', topic: 'unsub-reject:server', ref: 5 });
		expect(await client.waitFor((f) => f?.type === 'subscribed' && f.ref === 5)).toBeTruthy();
		const before = events.length;
		client.send({ type: 'revoke', topic: 'unsub-reject:server' });
		const revoked = await client.waitFor((f) => f?.event === 'revoked' && f.data?.topic === 'unsub-reject:server');
		expect(revoked, 'the revoke probe must answer').toBeTruthy();
		expect(revoked.data.removed, 'the server-side revoke must find the membership').toBe(true);
		await tick();
		expect(events.slice(before).filter((r) => r.event === EVENT)).toHaveLength(1);
		client.send({ type: 'subscribe', topic: 'after:server', ref: 6 });
		expect(await client.waitFor((f) => f?.type === 'subscribed' && f.ref === 6)).toBeTruthy();
	});
});

describeUWS('ADAPTER-ERR-UNSUBSCRIBE-HOOK on the built runtime', () => {
	let server;
	let client;
	/** @type {any[]} */
	const events = [];
	/** @type {() => void} */
	let disposeSink;

	beforeAll(async () => {
		server = await startRealRuntime({ variant: 'subhook' });
		disposeSink = setOperationalEventSink((record) => { events.push(record); });
		client = await connectRealClient(server.wsUrl);
	}, 400000);

	afterAll(async () => {
		client?.close();
		disposeSink?.();
		await server?.stop();
	});

	it('survives a throwing and a rejecting hook over a real socket, reporting each once', async () => {
		for (const [topic, ref] of [['unsub-throw:a', 11], ['unsub-reject:b', 12]]) {
			client.send({ type: 'subscribe', topic, ref });
			expect(await client.waitFor((f) => f?.type === 'subscribed' && f.ref === ref), topic + ' subscribed').not.toBeNull();
		}
		const before = events.length;
		client.send({ type: 'unsubscribe', topic: 'unsub-throw:a' });
		client.send({ type: 'unsubscribe', topic: 'unsub-reject:b' });
		// Membership as the server sees it, and proof the connection answers.
		client.send({ type: 'count', topic: 'unsub-throw:a' });
		const count = await client.waitFor((f) => f?.event === 'count' && f.data?.topic === 'unsub-throw:a');
		expect(count, 'the count probe must answer').not.toBeNull();
		expect(count.parsed.data.count).toBe(0);
		await tick();
		const mine = events.slice(before).filter((r) => r.event === EVENT);
		// The built runtime has its own module instance and reference key.
		expect(mine.map(r => r.attributes.topic.chars).sort((a, b) => a - b)).toEqual([13, 14]);
		expect(new Set(mine.map(r => r.attributes.topic.ref)).size).toBe(2);
		for (const r of mine) expect(r.attributes.topic.ref).toMatch(/^topic:[A-Za-z0-9_-]{16}$/);
		expect(JSON.stringify(mine)).not.toContain('unsub-throw:a');
		expect(JSON.stringify(mine)).not.toContain('unsub-reject:b');
		for (const record of mine) {
			expect(record.message).toBe(entry.problemPrefix);
			expect(record.component).toBe('runtime.subscribe');
			expect(record.severity).toBe('error');
			// The connection's own id, as its platform reports it to the app.
			expect(record.attributes.requestId ?? null).toBe(count.parsed.data.requestId);
			expect(record.attributes.error.message).toMatch(/unsubscribe hook probe/);
		}
		expect(entry.nextAction).toMatch(/attached error/i);
		client.send({ type: 'subscribe', topic: 'after:ok', ref: 13 });
		expect(await client.waitFor((f) => f?.type === 'subscribed' && f.ref === 13)).not.toBeNull();
	});

	it('platform.unsubscribe runs the same contained hook', async () => {
		client.send({ type: 'subscribe', topic: 'unsub-reject:server', ref: 14 });
		expect(await client.waitFor((f) => f?.type === 'subscribed' && f.ref === 14)).not.toBeNull();
		const before = events.length;
		client.send({ type: 'revoke', topic: 'unsub-reject:server' });
		const revoked = await client.waitFor((f) => f?.event === 'revoked' && f.data?.topic === 'unsub-reject:server');
		expect(revoked, 'the revoke probe must answer').not.toBeNull();
		expect(revoked.parsed.data.removed).toBe(true);
		await tick();
		expect(events.slice(before).filter((r) => r.event === EVENT)).toHaveLength(1);
		client.send({ type: 'subscribe', topic: 'after:server', ref: 15 });
		expect(await client.waitFor((f) => f?.type === 'subscribed' && f.ref === 15)).not.toBeNull();
	});
});

it('redacts the topic on a Vite unsubscribe failure over a real socket', async () => {
	const topic = 'private-dev-room';
	const dev = await bootViteDev({
		handler: { subscribe: () => true, unsubscribe() { throw new Error('dev hook failure'); } },
		pluginOptions: { allowedOrigins: '*' }
	});
	const records = [];
	const dispose = setOperationalEventSink(record => { if (record.event === EVENT) records.push(record); });
	let client;
	try {
		client = await connectRealClient('ws://127.0.0.1:' + dev.port + '/ws', {
			headers: { origin: 'http://127.0.0.1:' + dev.port }
		});
		client.send({ type: 'subscribe', topic, ref: 1 });
		expect(await client.waitFor(f => f?.type === 'subscribed' && f.ref === 1)).toBeTruthy();
		client.send({ type: 'unsubscribe', topic });
		client.send({ type: 'subscribe', topic: 'after', ref: 2 });
		expect(await client.waitFor(f => f?.type === 'subscribed' && f.ref === 2)).toBeTruthy();
		expect(records).toHaveLength(1);
		expect(records[0].attributes.topic).toEqual(privateValueMetadata(topic, 'topic'));
		expect(JSON.stringify(records)).not.toContain(topic);
	} finally {
		client?.close();
		dispose();
		await dev.close();
	}
});
