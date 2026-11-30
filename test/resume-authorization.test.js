// The standalone resume frame's topic decision, for the cases the shared
// fixtures do not reach: hooks are in-process here, so a test can mark a hook
// as a plugin side effect, hold a subscribe in its hook, and arm the gate. The
// decision is one function on all three surfaces
// (src/runtime/utils/resume-authorization.js); the three-surface suites are
// resume-authorization-real.test.js and resume-authorization-open-real.test.js.

import { describe, it, expect, afterEach } from 'vitest';
import { WS_HOOK_SIDE_EFFECT_ONLY, trackedSubscribe } from '../src/runtime/utils/ws-symbols.js';

let uWS = null;
try { uWS = (await import('uWebSockets.js')).default; } catch { uWS = null; }
if (!uWS && (process.env.REQUIRE_UWS === '1' || process.env.CI === 'true')) {
	throw new Error('uWebSockets.js is not installed; these suites would skip and report PASSED.');
}
const describeUWS = uWS ? describe : describe.skip;

/** @type {any} */
let server = null;
/** @type {any} */
let socket = null;

afterEach(async () => {
	try { socket?.terminate(); } catch { /* already gone */ }
	socket = null;
	await server?.close();
	server = null;
});

async function boot(handler, options = {}) {
	const { createTestServer } = await import('../src/testing.js');
	server = await createTestServer({ handler, ...options });
	const { WebSocket } = await import('ws');
	socket = new WebSocket(server.wsUrl);
	/** @type {any[]} */
	const frames = [];
	socket.on('message', (raw) => { try { frames.push(JSON.parse(raw.toString())); } catch { /* not JSON */ } });
	await new Promise((resolve, reject) => { socket.once('open', resolve); socket.once('error', reject); });
	const count = (type) => frames.filter((f) => f?.type === type).length;
	return {
		frames,
		send: (o) => socket.send(typeof o === 'string' ? o : JSON.stringify(o)),
		async waitFor(predicate, ms = 2000) {
			const deadline = Date.now() + ms;
			for (;;) {
				if (predicate()) return true;
				if (Date.now() > deadline) return false;
				await new Promise((r) => setTimeout(r, 10));
			}
		},
		resumed: () => count('resumed'),
		subscribed: () => count('subscribed'),
		denied() {
			/** @type {Record<string, string>} */
			const out = Object.create(null);
			for (const f of frames) {
				if (f?.event === 'denied' && typeof f.topic === 'string' && f.topic.startsWith('__replay:')) out[f.topic.slice(9)] = f.data?.code;
			}
			return out;
		}
	};
}

describeUWS('standalone resume authorization (createTestServer)', () => {
	it('never runs a plugin side-effect subscribe hook for a resume key', async () => {
		// A plugin's subscribe hook joins a roster and never decides. It is not an
		// authorization in force, so this is open access: the topic passes, and
		// the roster join must not happen for a connection that never subscribed.
		const joined = [];
		function subscribe(_ws, topic) { joined.push(topic); }
		subscribe[WS_HOOK_SIDE_EFFECT_ONLY] = true;
		let seen = null;
		const c = await boot({ subscribe, resume(_ws, ctx) { seen = ctx.lastSeenSeqs; } });
		c.send({ type: 'resume', sessionId: 's', lastSeenSeqs: { room: 1 } });
		expect(await c.waitFor(() => c.resumed() === 1)).toBe(true);
		expect(joined).toEqual([]);
		expect(seen).toEqual({ room: 1 });
	});

	it('hands over the frame\'s own map when no key is refused, and a filtered one when one is', async () => {
		const seen = [];
		const c = await boot({ resume(_ws, ctx) { seen.push(ctx.lastSeenSeqs); } });
		c.send({ type: 'resume', sessionId: 's', lastSeenSeqs: { a: 1, b: 2 } });
		expect(await c.waitFor(() => c.resumed() === 1)).toBe(true);
		expect(seen[0]).toEqual({ a: 1, b: 2 });
		expect(Object.getPrototypeOf(seen[0])).toBe(Object.prototype);
		// `__proto__` is sent as raw text: a JS literal would set a prototype.
		c.send('{"type":"resume","sessionId":"s","lastSeenSeqs":{"__proto__":1,"__x":1,"a":3}}');
		expect(await c.waitFor(() => c.resumed() === 2)).toBe(true);
		expect(Object.keys(seen[1])).toEqual(['a']);
		expect(c.denied()).toEqual(Object.fromEntries([['__proto__', 'INVALID_TOPIC'], ['__x', 'INVALID_TOPIC']]));
	});

	it('requires membership under the legacy grant gate with an app hook, without asking the hook', async () => {
		// The legacy gate lets the app hook decide WIRE subscribes; a resume
		// subscribes nothing, so membership is still what it is served on.
		const asked = [];
		let seen = null;
		const c = await boot({
			subscribe(_ws, topic) { asked.push(topic); },
			resume(_ws, ctx) { seen = ctx.lastSeenSeqs; }
		}, { authorizeWireSubscribe: true });
		c.send({ type: 'subscribe', topic: 'held', ref: 1 });
		expect(await c.waitFor(() => c.subscribed() === 1)).toBe(true);
		asked.length = 0;
		c.send({ type: 'resume', sessionId: 's', lastSeenSeqs: { held: 1, other: 2 } });
		expect(await c.waitFor(() => c.resumed() === 1)).toBe(true);
		expect(seen).toEqual({ held: 1 });
		expect(c.denied()).toEqual({ other: 'FORBIDDEN' });
		expect(asked).toEqual([]);
	});

	it('does not count membership an unfinished subscribe installed', async () => {
		// The hook installs the membership and then waits. Until that attempt
		// completes the membership is not a server decision, so a resume naming
		// the topic in that window is refused.
		let release = () => {};
		let seen = null;
		const c = await boot({
			subscribe(ws, topic) {
				if (topic !== 'slow') return undefined;
				trackedSubscribe(ws, topic);
				return new Promise((resolve) => { release = resolve; });
			},
			resume(_ws, ctx) { seen = ctx.lastSeenSeqs; }
		});
		c.send({ type: 'subscribe', topic: 'slow', ref: 1 });
		await new Promise((r) => setTimeout(r, 50));
		expect(server.platform.subscribers('slow'), 'the hook installed the membership').toBe(1);
		c.send({ type: 'resume', sessionId: 's', lastSeenSeqs: { slow: 3 } });
		expect(await c.waitFor(() => c.resumed() === 1)).toBe(true);
		expect(seen).toEqual({});
		expect(c.denied()).toEqual({ slow: 'FORBIDDEN' });
		release(undefined);
		expect(await c.waitFor(() => c.subscribed() === 1)).toBe(true);
		// Once the subscribe completed, the same topic is served.
		c.send({ type: 'resume', sessionId: 's', lastSeenSeqs: { slow: 3 } });
		expect(await c.waitFor(() => c.resumed() === 2)).toBe(true);
		expect(seen).toEqual({ slow: 3 });
	});

	it('refuses the index keys of an array-shaped map without running any hook', async () => {
		const asked = [];
		let seen = null;
		const c = await boot({
			subscribe(_ws, topic) { asked.push(topic); },
			resume(_ws, ctx) { seen = ctx.lastSeenSeqs; }
		});
		c.send({ type: 'resume', sessionId: 's', lastSeenSeqs: [5, 7] });
		expect(await c.waitFor(() => c.resumed() === 1)).toBe(true);
		expect({ ...seen }).toEqual({});
		expect(c.denied()).toEqual({ 0: 'FORBIDDEN', 1: 'FORBIDDEN' });
		expect(asked).toEqual([]);
	});
});
