// The standalone resume frame's topic decision, for the cases the shared
// fixtures do not reach: hooks are in-process here, so a test can mark a hook
// as a plugin side effect, hold a subscribe in its hook, and arm the gate. The
// decision is one function on all three surfaces
// (src/runtime/utils/resume-authorization.js); the three-surface suites are
// resume-authorization-real.test.js and resume-authorization-open-real.test.js.

import { describe, it, expect, afterEach } from 'vitest';
import { WS_HOOK_SIDE_EFFECT_ONLY, WS_RESUME_OFFSETS, WS_SUBSCRIPTIONS, trackedSubscribe } from '../src/runtime/utils/ws-symbols.js';
import { authorizeResumeTopics, takeDeferredRecover } from '../src/runtime/utils/resume-authorization.js';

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

describe('authorizeResumeTopics value validation', () => {
	it('accepts only non-negative safe integers for both served and kept keys, normalizing -0 to 0', () => {
		const heldSeqs = Object.assign(Object.create(null), {
			'held:ok': 42,
			'held:zero': 0,
			'held:negzero': -0,
			'held:max': Number.MAX_SAFE_INTEGER,
			constructor: 5,
			toString: 6,
			'held:str': '1',
			'held:obj': {},
			'held:float': 1.5,
			'held:neg': -1,
			'held:null': null,
			'held:undef': undefined,
			'held:nan': NaN,
			'held:inf': Infinity,
			'held:ninf': -Infinity,
			'held:unsafe': Number.MAX_SAFE_INTEGER + 1,
			'held:true': true,
			'held:false': false,
			'held:bigint': 1n
		});
		const ud = { [WS_SUBSCRIPTIONS]: new Set(Object.keys(heldSeqs)) };
		const res = authorizeResumeTopics({
			ud,
			seqs: heldSeqs,
			epochs: { 'held:ok': 3, 'held:nan': 3, 'held:unsafe': 3, 'held:true': 3 },
			allowNonAscii: false,
			allowSystem: false,
			authorizationInForce: true
		});
		expect(res.seqs).toEqual({
			'held:ok': 42,
			'held:zero': 0,
			'held:negzero': 0,
			'held:max': Number.MAX_SAFE_INTEGER,
			constructor: 5,
			toString: 6
		});
		expect(Object.is(res.seqs['held:negzero'], 0)).toBe(true);
		expect(res.epochs).toEqual({ 'held:ok': 3 });
		expect(res.refused).toEqual([]);

		// Deferred/kept branch under authorizationInForce: true with unheld topics.
		const keptSeqs = Object.assign(Object.create(null), {
			'kept:ok': 11,
			'kept:negzero': -0,
			'kept:max': Number.MAX_SAFE_INTEGER,
			constructor: 8,
			toString: 9,
			['__proto__']: 1,
			'kept:str': '1',
			'kept:obj': {},
			'kept:float': 1.5,
			'kept:neg': -1,
			'kept:null': null,
			'kept:undef': undefined,
			'kept:nan': NaN,
			'kept:inf': Infinity,
			'kept:ninf': -Infinity,
			'kept:unsafe': Number.MAX_SAFE_INTEGER + 1,
			'kept:true': true,
			'kept:false': false,
			'kept:bigint': 1n
		});
		const keptUd = { [WS_SUBSCRIPTIONS]: new Set() };
		const keptRes = authorizeResumeTopics({
			ud: keptUd,
			seqs: keptSeqs,
			epochs: { 'kept:ok': 4, 'kept:negzero': 2, 'kept:unsafe': 7 },
			allowNonAscii: false,
			allowSystem: false,
			authorizationInForce: true
		});
		expect(keptRes.seqs).toEqual({});
		expect(keptRes.epochs).toEqual({});
		expect(keptRes.refused).toEqual([['__proto__', 'INVALID_TOPIC']]);
		expect([...keptUd[WS_RESUME_OFFSETS].keys()]).toEqual(['kept:ok', 'kept:negzero', 'kept:max', 'constructor', 'toString']);
		expect(takeDeferredRecover(keptUd, 'kept:ok')).toEqual({ offset: 11, epoch: 4 });
		const negZeroEntry = takeDeferredRecover(keptUd, 'kept:negzero');
		expect(negZeroEntry).toEqual({ offset: 0, epoch: 2 });
		expect(Object.is(negZeroEntry?.offset, 0)).toBe(true);
		expect(takeDeferredRecover(keptUd, 'kept:max')).toEqual({ offset: Number.MAX_SAFE_INTEGER, epoch: undefined });
		expect(takeDeferredRecover(keptUd, 'constructor')).toEqual({ offset: 8, epoch: undefined });
		expect(takeDeferredRecover(keptUd, 'toString')).toEqual({ offset: 9, epoch: undefined });
		for (const badKey of ['__proto__', 'kept:str', 'kept:obj', 'kept:float', 'kept:neg', 'kept:null', 'kept:undef', 'kept:nan', 'kept:inf', 'kept:ninf', 'kept:unsafe', 'kept:true', 'kept:false', 'kept:bigint']) {
			expect(takeDeferredRecover(keptUd, badKey), badKey).toBeUndefined();
		}

		// Open posture applies the exact same predicate and prototype-key safety.
		const openSeqs = Object.assign(Object.create(null), {
			ok: 7,
			negzero: -0,
			constructor: 1,
			toString: 2,
			['__proto__']: 3,
			str: '7',
			obj: {},
			flt: 1.5,
			neg: -1,
			nil: null,
			nan: NaN,
			inf: Infinity,
			unsafe: Number.MAX_SAFE_INTEGER + 1,
			boolTrue: true,
			boolFalse: false,
			big: 1n
		});
		const openUd = { [WS_SUBSCRIPTIONS]: new Set() };
		const openRes = authorizeResumeTopics({
			ud: openUd,
			seqs: openSeqs,
			epochs: { ok: 2, nan: 2, unsafe: 2, boolTrue: 2 },
			allowNonAscii: false,
			allowSystem: false,
			authorizationInForce: false
		});
		expect(openRes.seqs).toEqual({ ok: 7, negzero: 0, constructor: 1, toString: 2 });
		expect(Object.is(openRes.seqs.negzero, 0)).toBe(true);
		expect(Object.getPrototypeOf(openRes.seqs)).toBe(Object.prototype);
		expect(openRes.epochs).toEqual({ ok: 2 });
		expect(openRes.refused).toEqual([['__proto__', 'INVALID_TOPIC']]);
	});
});

describeUWS('standalone resume authorization (createTestServer)', () => {
	it('defers a key when a plugin side-effect hook is exported, and runs that hook only for the subscribe', async () => {
		// A plugin's own subscribe hook may still refuse a topic, so exporting one
		// counts as an authorization in force: the key waits for its subscribe,
		// where the hook runs once, with the membership it belongs to.
		const joined = [];
		function subscribe(_ws, topic) { joined.push(topic); }
		subscribe[WS_HOOK_SIDE_EFFECT_ONLY] = true;
		const seen = [];
		const c = await boot({ subscribe, resume(_ws, ctx) { seen.push(ctx.lastSeenSeqs); } });
		c.send({ type: 'resume', sessionId: 's', lastSeenSeqs: { room: 1 } });
		expect(await c.waitFor(() => c.resumed() === 1)).toBe(true);
		expect(seen).toEqual([]);
		expect(joined).toEqual([]);
		expect(c.denied()).toEqual({});
		c.send({ type: 'subscribe', topic: 'room', ref: 1 });
		expect(await c.waitFor(() => c.subscribed() === 1)).toBe(true);
		expect(joined).toEqual(['room']);
		expect(seen).toEqual([{ room: 1 }]);
	});

	it.each([
		['subscribe: true', { subscribe: true }],
		['subscribe: {}', { subscribe: {} }],
		['subscribe: "yes"', { subscribe: 'yes' }],
		['subscribeBatch: true', { subscribeBatch: true }],
		['subscribeBatch: {}', { subscribeBatch: {} }]
	])('fails closed when %s is exported as a truthy non-function', async (_label, brokenHook) => {
		const seen = [];
		const handler = { resume(_ws, ctx) { seen.push({ ...ctx.lastSeenSeqs }); } };
		const c = await boot(handler);
		// Exercise the live frame boundary independently of startup validation.
		Object.assign(handler, brokenHook);
		c.send({ type: 'resume', sessionId: 's', lastSeenSeqs: { 'secret:room': 3 } });
		expect(await c.waitFor(() => c.resumed() === 1)).toBe(true);
		expect(seen).toEqual([]);
		expect(c.denied()).toEqual({});
		c.send({ type: 'subscribe', topic: 'secret:room', ref: 1 });
		c.send({ type: 'subscribe-batch', topics: ['secret:room'], ref: 2 });
		expect(await c.waitFor(() => c.frames.some((f) => f?.type === 'subscribe-denied' && f.ref === 1 && f.reason === 'INTERNAL_ERROR'))).toBe(true);
		expect(await c.waitFor(() => c.frames.some((f) => f?.type === 'subscribe-denied' && f.ref === 2 && f.reason === 'INTERNAL_ERROR'))).toBe(true);
		expect(seen).toEqual([]);
	});

	it('hands the hook a fresh plain object, with refused keys left out', async () => {
		const seen = [];
		const c = await boot({ resume(_ws, ctx) { seen.push(ctx.lastSeenSeqs); } });
		c.send({ type: 'resume', sessionId: 's', lastSeenSeqs: { a: 1, b: 2 } });
		expect(await c.waitFor(() => c.resumed() === 1)).toBe(true);
		expect(seen[0]).toEqual({ a: 1, b: 2 });
		// `__proto__` is sent as raw text: a JS literal would set a prototype.
		c.send('{"type":"resume","sessionId":"s","lastSeenSeqs":{"__proto__":1,"__x":1,"a":3}}');
		expect(await c.waitFor(() => c.resumed() === 2)).toBe(true);
		expect(Object.keys(seen[1])).toEqual(['a']);
		expect(Object.getPrototypeOf(seen[1])).toBe(Object.prototype);
		expect(c.denied()).toEqual(Object.fromEntries([['__proto__', 'INVALID_TOPIC'], ['__x', 'INVALID_TOPIC']]));
	});

	it('serves held topics and defers the rest under the legacy grant gate with an app hook, without asking the hook', async () => {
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
		expect(c.denied()).toEqual({});
		expect(asked).toEqual([]);
		c.send({ type: 'subscribe', topic: 'other', ref: 2 });
		expect(await c.waitFor(() => c.subscribed() === 2)).toBe(true);
		expect(seen).toEqual({ other: 2 });
		expect(asked).toEqual(['other']);
	});

	it('does not count membership an unfinished subscribe installed', async () => {
		// The hook installs the membership and then waits. Until that attempt
		// completes the membership is not a server decision, so the resume
		// defers the topic instead of serving it.
		let release = () => {};
		const seen = [];
		const c = await boot({
			subscribe(ws, topic) {
				if (topic !== 'slow') return undefined;
				trackedSubscribe(ws, topic);
				return new Promise((resolve) => { release = resolve; });
			},
			resume(_ws, ctx) { seen.push(ctx.lastSeenSeqs); }
		});
		c.send({ type: 'subscribe', topic: 'slow', ref: 1 });
		await new Promise((r) => setTimeout(r, 50));
		expect(server.platform.subscribers('slow'), 'the hook installed the membership').toBe(1);
		c.send({ type: 'resume', sessionId: 's', lastSeenSeqs: { slow: 3 } });
		expect(await c.waitFor(() => c.resumed() === 1)).toBe(true);
		expect(seen).toEqual([]);
		release(undefined);
		expect(await c.waitFor(() => c.subscribed() === 1)).toBe(true);
		// Once the subscribe completed, the same topic is served.
		c.send({ type: 'resume', sessionId: 's', lastSeenSeqs: { slow: 3 } });
		expect(await c.waitFor(() => c.resumed() === 2)).toBe(true);
		expect(seen[seen.length - 1]).toEqual({ slow: 3 });
	});

	it('recovers a deferred key once, through the topic\'s next subscribe', async () => {
		const seen = [];
		const c = await boot({
			subscribe() { return undefined; },
			resume(_ws, ctx) { seen.push({ seqs: { ...ctx.lastSeenSeqs }, epochs: ctx.lastSeenEpochs ? { ...ctx.lastSeenEpochs } : null }); }
		});
		c.send({ type: 'resume', sessionId: 's', lastSeenSeqs: { room: 4 }, lastSeenEpochs: { room: 9 } });
		expect(await c.waitFor(() => c.resumed() === 1)).toBe(true);
		c.send({ type: 'subscribe', topic: 'room', ref: 1 });
		expect(await c.waitFor(() => c.subscribed() === 1)).toBe(true);
		expect(seen).toEqual([{ seqs: { room: 4 }, epochs: { room: 9 } }]);
		c.send({ type: 'unsubscribe', topic: 'room' });
		c.send({ type: 'subscribe', topic: 'room', ref: 2 });
		expect(await c.waitFor(() => c.subscribed() === 2)).toBe(true);
		expect(seen).toHaveLength(1);
	});

	it('lets each resume frame replace what the previous one deferred', async () => {
		const seen = [];
		const c = await boot({
			subscribe() { return undefined; },
			resume(_ws, ctx) { seen.push({ ...ctx.lastSeenSeqs }); }
		});
		c.send({ type: 'resume', sessionId: 's', lastSeenSeqs: { a: 1 } });
		c.send({ type: 'resume', sessionId: 's', lastSeenSeqs: { b: 2 } });
		expect(await c.waitFor(() => c.resumed() === 2)).toBe(true);
		c.send({ type: 'subscribe-batch', topics: ['a', 'b'], ref: 1 });
		expect(await c.waitFor(() => c.subscribed() === 2)).toBe(true);
		expect(seen).toEqual([{ b: 2 }]);
	});

	it('defers the index keys of an array-shaped map without running any hook', async () => {
		const asked = [];
		let seen = null;
		const c = await boot({
			subscribe(_ws, topic) { asked.push(topic); },
			resume(_ws, ctx) { seen = ctx.lastSeenSeqs; }
		});
		c.send({ type: 'resume', sessionId: 's', lastSeenSeqs: [5, 7] });
		expect(await c.waitFor(() => c.resumed() === 1)).toBe(true);
		expect(seen).toBeNull();
		expect(c.denied()).toEqual({});
		expect(asked).toEqual([]);
		c.send({ type: 'subscribe', topic: '0', ref: 1 });
		expect(await c.waitFor(() => c.subscribed() === 1)).toBe(true);
		expect(seen).toEqual({ 0: 5 });
	});

	it('lets a refused subscribe take the kept key, so a later allowed one recovers nothing', async () => {
		let allow = false;
		const seen = [];
		const c = await boot({
			subscribeBatch(_ws, topics) { return Object.fromEntries(topics.map((t) => [t, allow ? true : false])); },
			resume(_ws, ctx) { seen.push({ ...ctx.lastSeenSeqs }); }
		});
		c.send({ type: 'resume', sessionId: 's', lastSeenSeqs: { room: 5 } });
		expect(await c.waitFor(() => c.resumed() === 1)).toBe(true);
		c.send({ type: 'subscribe-batch', topics: ['room'], ref: 1 });
		expect(await c.waitFor(() => c.frames.some((f) => f?.type === 'subscribe-denied' && f.ref === 1))).toBe(true);
		allow = true;
		c.send({ type: 'subscribe', topic: 'room', ref: 2 });
		expect(await c.waitFor(() => c.subscribed() === 1)).toBe(true);
		expect(seen).toEqual([]);
	});

	it('keeps an offset handed back after a newer resume frame out of that frame\'s set', async () => {
		// The hook holds the first subscribe for `room` and then throttles it;
		// a second resume frame arrives while it waits.
		let release = () => {};
		let held = false;
		const seen = [];
		const c = await boot({
			subscribe(_ws, topic, { platform }) {
				if (topic !== 'room' || held) return undefined;
				held = true;
				return new Promise((resolve) => { release = () => resolve('RATE_LIMITED'); platform.send(_ws, 'probe', 'parked', null); });
			},
			resume(_ws, ctx) { seen.push({ ...ctx.lastSeenSeqs }); }
		});
		c.send({ type: 'resume', sessionId: 's', lastSeenSeqs: { room: 5 } });
		expect(await c.waitFor(() => c.resumed() === 1)).toBe(true);
		c.send({ type: 'subscribe', topic: 'room', ref: 1 });
		expect(await c.waitFor(() => c.frames.some((f) => f?.event === 'parked'))).toBe(true);
		c.send({ type: 'resume', sessionId: 's', lastSeenSeqs: { other: 1 } });
		expect(await c.waitFor(() => c.resumed() === 2)).toBe(true);
		release();
		expect(await c.waitFor(() => c.frames.some((f) => f?.type === 'subscribe-denied' && f.ref === 1 && f.reason === 'RATE_LIMITED'))).toBe(true);
		c.send({ type: 'subscribe', topic: 'room', ref: 2 });
		c.send({ type: 'subscribe', topic: 'other', ref: 3 });
		expect(await c.waitFor(() => c.subscribed() === 2)).toBe(true);
		// The newer frame named only `other`: `room` is not recovered from the
		// offset its throttled subscribe handed back.
		expect(seen).toEqual([{ other: 1 }]);
	});

	it('hands the offset back for a topic that went live without its history while its throttled subscribe waited', async () => {
		// The first subscribe for `room` takes the kept offset and waits in the
		// hook; a second one lands meanwhile; the first is then throttled.
		let release = () => {};
		let calls = 0;
		const seen = [];
		const c = await boot({
			subscribe(_ws, topic, { platform }) {
				if (topic !== 'room' || calls++ > 0) return undefined;
				return new Promise((resolve) => { release = () => resolve('RATE_LIMITED'); platform.send(_ws, 'probe', 'parked', null); });
			},
			resume(_ws, ctx) { seen.push({ ...ctx.lastSeenSeqs }); }
		});
		c.send({ type: 'resume', sessionId: 's', lastSeenSeqs: { room: 5 } });
		expect(await c.waitFor(() => c.resumed() === 1)).toBe(true);
		c.send({ type: 'subscribe', topic: 'room', ref: 1 });
		expect(await c.waitFor(() => c.frames.some((f) => f?.event === 'parked'))).toBe(true);
		c.send({ type: 'subscribe', topic: 'room', ref: 2 });
		expect(await c.waitFor(() => c.frames.some((f) => f?.type === 'subscribed' && f.ref === 2))).toBe(true);
		release();
		expect(await c.waitFor(() => c.frames.some((f) => f?.type === 'subscribe-denied' && f.ref === 1 && f.reason === 'RATE_LIMITED'))).toBe(true);
		c.send({ type: 'subscribe', topic: 'room', ref: 3 });
		expect(await c.waitFor(() => c.frames.some((f) => f?.type === 'subscribed' && f.ref === 3))).toBe(true);
		// The second subscribe took nothing and landed plain, so the topic is live
		// without the history the throttled one took: its offset came back, and
		// the next subscribe fills the gap.
		expect(seen).toEqual([{ room: 5 }]);
	});

	it('lets a subscribe with its own recover take the kept key without using it', async () => {
		const seen = [];
		const c = await boot({
			subscribe() { return undefined; },
			resume(_ws, ctx) { seen.push({ ...ctx.lastSeenSeqs }); }
		});
		c.send({ type: 'resume', sessionId: 's', lastSeenSeqs: { room: 0 } });
		expect(await c.waitFor(() => c.resumed() === 1)).toBe(true);
		c.send({ type: 'subscribe', topic: 'room', ref: 1, recover: { offset: 7 } });
		expect(await c.waitFor(() => c.subscribed() === 1)).toBe(true);
		c.send({ type: 'unsubscribe', topic: 'room' });
		c.send({ type: 'subscribe', topic: 'room', ref: 2 });
		expect(await c.waitFor(() => c.subscribed() === 2)).toBe(true);
		expect(seen).toEqual([{ room: 7 }]);
	});

	it('lets a ref-less subscribe take the kept key without recovering it', async () => {
		const seen = [];
		const c = await boot({
			subscribe() { return undefined; },
			resume(_ws, ctx) { seen.push({ ...ctx.lastSeenSeqs }); }
		});
		c.send({ type: 'resume', sessionId: 's', lastSeenSeqs: { room: 3 } });
		expect(await c.waitFor(() => c.resumed() === 1)).toBe(true);
		c.send({ type: 'subscribe', topic: 'room' });
		expect(await c.waitFor(() => server.platform.subscribers('room') === 1), 'the ref-less subscribe lands').toBe(true);
		c.send({ type: 'unsubscribe', topic: 'room' });
		c.send({ type: 'subscribe', topic: 'room', ref: 1 });
		expect(await c.waitFor(() => c.subscribed() === 1)).toBe(true);
		expect(seen).toEqual([]);
	});

	it('recovers nothing for a kept key whose subscribe the strict gate refuses', async () => {
		const seen = [];
		const c = await boot({
			subscribe() { return undefined; },
			resume(_ws, ctx) { seen.push({ ...ctx.lastSeenSeqs }); }
		}, { authorizeWireSubscribe: 'strict' });
		c.send({ type: 'resume', sessionId: 's', lastSeenSeqs: { room: 3 } });
		expect(await c.waitFor(() => c.resumed() === 1)).toBe(true);
		c.send({ type: 'subscribe', topic: 'room', ref: 1 });
		expect(await c.waitFor(() => c.frames.some((f) => f?.type === 'subscribe-denied' && f.ref === 1))).toBe(true);
		expect(seen).toEqual([]);
	});

	it('serves nothing for a kept key whose subscribe is withdrawn while its hook is parked', async () => {
		let release = () => {};
		const seen = [];
		const c = await boot({
			subscribe(_ws, topic, { platform }) {
				if (topic !== 'room') return undefined;
				return new Promise((resolve) => { release = resolve; platform.send(_ws, 'probe', 'parked', null); });
			},
			resume(_ws, ctx) { seen.push({ ...ctx.lastSeenSeqs }); }
		});
		c.send({ type: 'resume', sessionId: 's', lastSeenSeqs: { room: 3 } });
		expect(await c.waitFor(() => c.resumed() === 1)).toBe(true);
		c.send({ type: 'subscribe', topic: 'room', ref: 1 });
		expect(await c.waitFor(() => c.frames.some((f) => f?.event === 'parked'))).toBe(true);
		c.send({ type: 'unsubscribe', topic: 'room' });
		// Frames are handled in order: once a later subscribe is acked, the
		// unsubscribe has landed.
		c.send({ type: 'subscribe', topic: 'probe', ref: 9 });
		expect(await c.waitFor(() => c.subscribed() === 1)).toBe(true);
		release(undefined);
		expect(await c.waitFor(() => c.frames.some((f) => f?.type === 'subscribe-denied' && f.ref === 1))).toBe(true);
		expect(seen).toEqual([]);
	});
});
