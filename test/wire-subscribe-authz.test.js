// Tests for wire-subscribe authorization (`authorizeWireSubscribe`).
//
// With the policy on, a CLIENT-initiated subscribe / subscribe-batch wire frame
// is honored only for a topic the server already authorized for that connection
// via platform.subscribe - unless the app exports its own subscribe hook, which
// then decides. This closes the raw-wire bypass where a client subscribes to a
// topic it was never granted (a private room, another tenant's channel) and
// receives its fan-out, because the server-side guard ran only on the
// server-initiated subscribe, not the client's wire frame.

import { describe, it, expect, afterEach } from 'vitest';

let uWS;
try {
	uWS = (await import('uWebSockets.js')).default;
} catch {
	uWS = null;
}
const describeUWS = uWS ? describe : describe.skip;

let server;

async function connectClient(url) {
	const { WebSocket } = await import('ws');
	const ws = new WebSocket(url);
	const frames = [];
	ws.on('message', (data) => { frames.push(JSON.parse(data.toString())); });
	await new Promise((resolve, reject) => {
		ws.on('open', resolve);
		ws.on('error', reject);
	});
	return { ws, frames };
}

/** Send a subscribe frame with a ref and wait for its subscribed / subscribe-denied ack. */
async function subscribeAndAwait(ws, frames, topic, ref) {
	ws.send(JSON.stringify({ type: 'subscribe', topic, ref }));
	return waitForAck(frames, ref);
}

function waitForAck(frames, ref) {
	return new Promise((resolve) => {
		const started = Date.now();
		const poll = () => {
			const ack = frames.find((f) => (f.type === 'subscribed' || f.type === 'subscribe-denied') && f.ref === ref);
			if (ack) return resolve(ack);
			if (Date.now() - started > 2000) return resolve(null);
			setTimeout(poll, 5);
		};
		poll();
	});
}

describeUWS('wire-subscribe authorization', () => {
	afterEach(async () => {
		await server?.close();
		server = null;
	});

	it.each([
		['upgrade alone', {}, {}, false],
		['explicit public topics', {}, { authorizeWireSubscribe: false }, true],
		['an application subscribe hook', { subscribe: () => null }, {}, true],
		['an application batch hook', { subscribeBatch: () => ({}) }, {}, true]
	])('checks ungranted private topics behind upgrade with %s', async (_name, hooks, options, allowed) => {
		const { createTestServer } = await import('../src/testing.js');
		server = await createTestServer({
			handler: { upgrade: () => ({ id: 1 }), open(ws) { ws.subscribe('user:1'); }, ...hooks },
			...options
		});
		const { ws, frames } = await connectClient(server.wsUrl);
		try {
			const expected = allowed ? { type: 'subscribed' } : { type: 'subscribe-denied', reason: 'FORBIDDEN' };
			expect(await subscribeAndAwait(ws, frames, 'user:2', 1)).toMatchObject(expected);
			ws.send(JSON.stringify({ type: 'subscribe-batch', topics: ['admin'], ref: 2 }));
			expect(await waitForAck(frames, 2)).toMatchObject(expected);
			expect(server.platform.subscribers('user:1')).toBe(1);
			expect(server.platform.subscribers('user:2')).toBe(Number(allowed));
			expect(server.platform.subscribers('admin')).toBe(Number(allowed));
		} finally { ws.close(); }
	});

	it('keeps the default specific to each upgrade and preserves later platform arming', async () => {
		const { createTestServer } = await import('../src/testing.js');
		const handler = {};
		server = await createTestServer({ handler });
		const clients = [];
		async function connect() {
			const client = await connectClient(server.wsUrl);
			clients.push(client);
			return (topic, ref) => subscribeAndAwait(client.ws, client.frames, topic, ref);
		}
		try {
			const early = await connect();
			expect(await early('news', 1)).toMatchObject({ type: 'subscribed' });
			handler.upgrade = () => ({ id: 1 });
			handler.subscribe = () => null;
			const gated = await connect();
			expect(await gated('allowed', 1)).toMatchObject({ type: 'subscribed' });
			delete handler.subscribe;
			expect(await gated('admin', 2)).toMatchObject({ type: 'subscribe-denied', reason: 'FORBIDDEN' });
			const authenticated = await connect();
			delete handler.upgrade;
			const publicClient = await connect();
			expect(await publicClient('room', 1)).toMatchObject({ type: 'subscribed' });
			expect(await authenticated('room', 1)).toMatchObject({ type: 'subscribe-denied' });
			expect(await early('room', 2)).toMatchObject({ type: 'subscribed' });
			server.platform.authorizeWireSubscribe();
			expect(server.platform.subscribers('allowed')).toBe(0);
			expect(server.platform.subscribers('news')).toBe(0);
			expect(server.platform.subscribers('room')).toBe(0);
			expect(await publicClient('news', 2)).toMatchObject({ type: 'subscribe-denied' });
		} finally {
			for (const { ws } of clients) ws.close();
		}
	});

	it.each([false, true])('reads an upgrade getter once per request (installed by init: %s)', async duringInit => {
		const { createTestServer } = await import('../src/testing.js');
		let reads = 0;
		function install() {
			Object.defineProperty(this, 'upgrade', {
				get() { reads++; return Object.assign(() => ({ id: 1 }), { call: null }); }
			});
		}
		const handler = {};
		if (duringInit) handler.init = install;
		else install.call(handler);
		server = await createTestServer({ handler });
		expect(reads).toBe(0);
		const { ws, frames } = await connectClient(server.wsUrl);
		try {
			expect(reads).toBe(1);
			expect(await subscribeAndAwait(ws, frames, 'admin', 1)).toMatchObject({ type: 'subscribe-denied', reason: 'FORBIDDEN' });
		} finally { ws.close(); }
	});

	it('denies a raw client subscribe to a topic the server never authorized (no app hook)', async () => {
		const { createTestServer } = await import('../src/testing.js');
		server = await createTestServer({ authorizeWireSubscribe: true, handler: {} });
		const { ws, frames } = await connectClient(server.wsUrl);

		const ack = await subscribeAndAwait(ws, frames, 'private:room-42', 1);
		expect(ack).toMatchObject({ type: 'subscribe-denied', topic: 'private:room-42', reason: 'FORBIDDEN' });
		expect(server.platform.subscribers('private:room-42')).toBe(0);

		ws.close();
	});

	it('allows a raw client subscribe to a topic the server already authorized via platform.subscribe', async () => {
		const { createTestServer } = await import('../src/testing.js');
		let capturedWs = null;
		server = await createTestServer({ authorizeWireSubscribe: true, handler: { open(ws) { capturedWs = ws; } } });
		const { ws, frames } = await connectClient(server.wsUrl);
		await new Promise(r => setTimeout(r, 30));

		// Server authorizes the subscription (the RPC path's platform.subscribe).
		expect(await server.platform.subscribe(capturedWs, 'game:7')).toBeNull();

		// The client's follow-on wire frame for that same topic is honored.
		const ack = await subscribeAndAwait(ws, frames, 'game:7', 2);
		expect(ack).toMatchObject({ type: 'subscribed', topic: 'game:7' });

		ws.close();
	});

	it('defers to an app subscribe hook when one is exported (hook decides, gate does not hard-deny)', async () => {
		const { createTestServer } = await import('../src/testing.js');
		server = await createTestServer({
			authorizeWireSubscribe: true,
			handler: {
				subscribe(_ws, topic) { return topic.startsWith('ok:') ? undefined : 'FORBIDDEN'; }
			}
		});
		const { ws, frames } = await connectClient(server.wsUrl);

		// Hook allows this one even though the server never platform.subscribe'd it.
		const okAck = await subscribeAndAwait(ws, frames, 'ok:public', 1);
		expect(okAck).toMatchObject({ type: 'subscribed', topic: 'ok:public' });

		// Hook denies this one.
		const noAck = await subscribeAndAwait(ws, frames, 'no:secret', 2);
		expect(noAck).toMatchObject({ type: 'subscribe-denied', reason: 'FORBIDDEN' });

		ws.close();
	});

	it("strict mode requires both the server grant and the app hook's allow", async () => {
		const { createTestServer } = await import('../src/testing.js');
		let capturedWs = null;
		let denyNo = false;
		server = await createTestServer({
			authorizeWireSubscribe: 'strict',
			handler: {
				open(ws) { capturedWs = ws; },
				subscribe(_ws, topic) { return topic.startsWith('no:') && denyNo ? 'FORBIDDEN' : undefined; }
			}
		});
		const { ws, frames } = await connectClient(server.wsUrl);
		await new Promise(r => setTimeout(r, 30));

		// The hook alone cannot admit a tenant/room topic the server never granted.
		expect(await subscribeAndAwait(ws, frames, 'ok:ungranted', 31))
			.toMatchObject({ type: 'subscribe-denied', reason: 'FORBIDDEN' });

		// A grant plus hook allow succeeds.
		expect(await server.platform.subscribe(capturedWs, 'ok:granted')).toBeNull();
		expect(await subscribeAndAwait(ws, frames, 'ok:granted', 32))
			.toMatchObject({ type: 'subscribed', topic: 'ok:granted' });

		// A grant cannot override an app-level denial either.
		expect(await server.platform.subscribe(capturedWs, 'no:granted')).toBeNull();
		denyNo = true;
		expect(await subscribeAndAwait(ws, frames, 'no:granted', 33))
			.toMatchObject({ type: 'subscribe-denied', reason: 'FORBIDDEN' });

		ws.close();
	});

	it('off by default: a client may subscribe to any valid topic (standalone adapter contract)', async () => {
		const { createTestServer } = await import('../src/testing.js');
		server = await createTestServer({ handler: {} });
		const { ws, frames } = await connectClient(server.wsUrl);

		const ack = await subscribeAndAwait(ws, frames, 'anything:goes', 1);
		expect(ack).toMatchObject({ type: 'subscribed', topic: 'anything:goes' });

		ws.close();
	});

	it('platform.authorizeWireSubscribe() arms the policy at runtime', async () => {
		const { createTestServer } = await import('../src/testing.js');
		server = await createTestServer({ handler: {} });
		const { ws, frames } = await connectClient(server.wsUrl);

		// Before arming: allowed.
		expect(await subscribeAndAwait(ws, frames, 'free:1', 1)).toMatchObject({ type: 'subscribed' });

		// Arm it (what svelte-realtime does at init).
		expect(server.platform.authorizeWireSubscribe()).toBe('legacy');

		expect(server.platform.subscribers('free:1')).toBe(0);
		await expect.poll(() => frames.find(f => f.type === 'subscribe-denied' && f.ref === 1)).toMatchObject({ topic: 'free:1', reason: 'FORBIDDEN' });

		// After arming: a never-authorized topic is denied.
		expect(await subscribeAndAwait(ws, frames, 'free:2', 2)).toMatchObject({ type: 'subscribe-denied', reason: 'FORBIDDEN' });

		ws.close();
	});

	it('retains explicit grants and subscriptions approved by an application hook', async () => {
		const { createTestServer } = await import('../src/testing.js');
		let socket;
		server = await createTestServer({ handler: { open(ws) { socket = ws; }, subscribe() {} } });
		const { ws, frames } = await connectClient(server.wsUrl);
		expect(await subscribeAndAwait(ws, frames, 'granted', 21)).toMatchObject({ type: 'subscribed' });
		expect(await subscribeAndAwait(ws, frames, 'approved', 22)).toMatchObject({ type: 'subscribed' });
		await server.platform.subscribe(socket, 'granted');
		server.platform.authorizeWireSubscribe();
		expect(server.platform.subscribers('granted')).toBe(1);
		expect(server.platform.subscribers('approved')).toBe(1);
		ws.close();
	});

	it('rechecks hook-approved memberships after upgrade on the first strict arm', async () => {
		const { createTestServer } = await import('../src/testing.js');
		let socket;
		server = await createTestServer({
			handler: { upgrade: () => ({}), open(ws) { socket = ws; }, subscribe() {} }
		});
		const { ws, frames } = await connectClient(server.wsUrl);
		try {
			expect(await subscribeAndAwait(ws, frames, 'single', 1)).toMatchObject({ type: 'subscribed' });
			ws.send(JSON.stringify({ type: 'subscribe-batch', topics: ['batch', 'confirmed'], ref: 2 }));
			await expect.poll(() => frames.filter(f => f.ref === 2 && f.type === 'subscribed').length).toBe(2);
			expect(await server.platform.subscribe(socket, 'confirmed')).toBeNull();
			server.platform.authorizeWireSubscribe('strict');
			expect(server.platform.subscribers('single')).toBe(0);
			expect(server.platform.subscribers('batch')).toBe(0);
			expect(server.platform.subscribers('confirmed')).toBe(1);
		} finally { ws.close(); }
	});

	it('preserves a later explicit grant across strict arming', async () => {
		const { createTestServer } = await import('../src/testing.js');
		let socket;
		server = await createTestServer({ handler: { open(ws) { socket = ws; } } });
		const { ws, frames } = await connectClient(server.wsUrl);
		expect(await subscribeAndAwait(ws, frames, 'granted', 23)).toMatchObject({ type: 'subscribed' });
		await server.platform.subscribe(socket, 'granted');
		server.platform.authorizeWireSubscribe('strict');
		expect(server.platform.subscribers('granted')).toBe(1);
		ws.close();
	});

	it('strict runtime arming is latched and cannot be downgraded by a legacy caller', async () => {
		const { createTestServer } = await import('../src/testing.js');
		server = await createTestServer({ handler: {} });

		expect(server.platform.authorizeWireSubscribe('strict')).toBe('strict');
		expect(server.platform.authorizeWireSubscribe()).toBe('strict');
		expect(() => server.platform.authorizeWireSubscribe('loose')).toThrow(/legacy.*strict/);
	});

	it('honors revocation while a held observer hook is parked across strict arming', async () => {
		const { createTestServer } = await import('../src/testing.js');
		let capturedWs = null;
		let observing = false;
		let hookStarted;
		let releaseHook;
		const started = new Promise((resolve) => { hookStarted = resolve; });
		const parked = new Promise((resolve) => { releaseHook = resolve; });
		server = await createTestServer({
			handler: {
				open(ws) { capturedWs = ws; },
				async subscribe() { if (observing) { hookStarted(); await parked; } }
			}
		});
		const { ws } = await connectClient(server.wsUrl);
		await new Promise(r => setTimeout(r, 30));

		expect(await server.platform.subscribe(capturedWs, 'tenant:victim')).toBeNull();
		observing = true;
		const checking = server.platform.checkSubscribe(capturedWs, 'tenant:victim', { requireGrant: true });
		await started;
		expect(server.platform.authorizeWireSubscribe('strict')).toBe('strict');
		expect(server.platform.unsubscribe(capturedWs, 'tenant:victim')).toBe(true);
		releaseHook();
		expect(await checking).toBe('FORBIDDEN');

		ws.close();
	});

	it('strict arming tightens a subscribe batch already parked in an app hook', async () => {
		const { createTestServer } = await import('../src/testing.js');
		let hookStarted;
		let releaseHook;
		const started = new Promise((resolve) => { hookStarted = resolve; });
		const parked = new Promise((resolve) => { releaseHook = resolve; });
		server = await createTestServer({
			handler: {
				async subscribeBatch(_ws, topics) {
					hookStarted();
					await parked;
					return Object.fromEntries(topics.map((topic) => [topic, null]));
				}
			}
		});
		const { ws, frames } = await connectClient(server.wsUrl);

		ws.send(JSON.stringify({ type: 'subscribe-batch', topics: ['tenant:victim'], ref: 34 }));
		await started;
		expect(server.platform.authorizeWireSubscribe('strict')).toBe('strict');
		releaseHook();
		expect(await waitForAckTopic(frames, 34, 'tenant:victim'))
			.toMatchObject({ type: 'subscribe-denied', reason: 'FORBIDDEN' });

		ws.close();
	});

	it('subscribe-batch: denies un-authorized topics, honors server-authorized ones, in one frame', async () => {
		const { createTestServer } = await import('../src/testing.js');
		let capturedWs = null;
		server = await createTestServer({ authorizeWireSubscribe: true, handler: { open(ws) { capturedWs = ws; } } });
		const { ws, frames } = await connectClient(server.wsUrl);
		await new Promise(r => setTimeout(r, 30));

		expect(await server.platform.subscribe(capturedWs, 'allowed:a')).toBeNull();

		ws.send(JSON.stringify({ type: 'subscribe-batch', topics: ['allowed:a', 'denied:b'], ref: 9 }));
		const [a, b] = await Promise.all([
			waitForAckTopic(frames, 9, 'allowed:a'),
			waitForAckTopic(frames, 9, 'denied:b')
		]);
		expect(a).toMatchObject({ type: 'subscribed', topic: 'allowed:a' });
		expect(b).toMatchObject({ type: 'subscribe-denied', topic: 'denied:b', reason: 'FORBIDDEN' });

		ws.close();
	});

	it('preserves a later server grant for a topic a client joined and left before arming, and revokes 3+ early wire topics', async () => {
		const { createTestServer } = await import('../src/testing.js');
		let capturedWs = null;
		server = await createTestServer({ handler: { open(ws) { capturedWs = ws; } } });
		const { ws, frames } = await connectClient(server.wsUrl);
		await new Promise(r => setTimeout(r, 30));

		// Join and leave before arming, then grant from the server.
		ws.send(JSON.stringify({ type: 'subscribe', topic: 'regranted', ref: 40 }));
		expect(await waitForAckTopic(frames, 40, 'regranted')).toMatchObject({ type: 'subscribed' });
		ws.send(JSON.stringify({ type: 'unsubscribe', topic: 'regranted' }));
		await new Promise(r => setTimeout(r, 20));
		expect(await server.platform.subscribe(capturedWs, 'regranted')).toBeNull();

		// Hold 3 simultaneous early wire topics to exercise inline-to-Map promotion.
		ws.send(JSON.stringify({ type: 'subscribe-batch', topics: ['early:1', 'early:2', 'early:3'], ref: 41 }));
		for (const topic of ['early:1', 'early:2', 'early:3']) {
			expect(await waitForAckTopic(frames, 41, topic)).toMatchObject({ type: 'subscribed' });
		}

		expect(server.platform.authorizeWireSubscribe('strict')).toBe('strict');
		await new Promise((resolve) => {
			const started = Date.now();
			const poll = () => {
				if (frames.filter((f) => f.type === 'subscribe-denied' && f.ref === 41).length === 3) return resolve();
				if (Date.now() - started > 2000) return resolve();
				setTimeout(poll, 5);
			};
			poll();
		});
		expect(frames.filter((f) => f.type === 'subscribe-denied' && f.ref === 41).map((f) => f.topic).sort())
			.toEqual(['early:1', 'early:2', 'early:3']);
		expect(server.platform.subscribers('regranted')).toBe(1);
		expect(server.platform.subscribers('early:1')).toBe(0);
		expect(server.platform.subscribers('early:2')).toBe(0);
		expect(server.platform.subscribers('early:3')).toBe(0);

		ws.close();
	});

	it('does not duplicate a topic across inline early-wire slots when slot 0 is cleared before re-subscribing slot 1', async () => {
		const { addWireSubscription, confirmServerGrant, recheckWireSubscriptions, WS_SUBSCRIPTIONS } = await import('../src/runtime/utils/ws-symbols.js');
		const subs = new Set();
		addWireSubscription(subs, 'topic:a', 1, false);
		addWireSubscription(subs, 'topic:b', 2, false);
		// Clear slot 0 via server grant, then remove topic:b directly and re-subscribe it via wire.
		confirmServerGrant(subs, 'topic:a');
		subs.delete('topic:b');
		addWireSubscription(subs, 'topic:b', 3, false);
		// A subsequent server grant for topic:b must clear the single slot, not leave a duplicate behind.
		confirmServerGrant(subs, 'topic:b');
		const denied = [];
		const fakeWs = { getUserData: () => ({ [WS_SUBSCRIPTIONS]: subs }), unsubscribe: () => true };
		recheckWireSubscriptions(fakeWs, false, (t, ref) => denied.push({ t, ref }));
		expect(denied).toEqual([]);
		expect(subs.has('topic:b')).toBe(true);
	});

	it.each([
		['implicit upgrade default', { upgrade: () => ({ id: 1 }) }, {}],
		['explicit authorizeWireSubscribe: true', {}, { authorizeWireSubscribe: true }]
	])('does not let a marked plugin subscribeBatch mask an app subscribe hook (%s)', async (_label, baseHooks, options) => {
		const { createTestServer } = await import('../src/testing.js');
		const { markSideEffectHooks } = await import('../src/subscriptions.js');
		let appSubscribeCalls = 0;
		let capturedWs = null;
		const pluginHooks = markSideEffectHooks({ subscribeBatch() { return {}; } }, ['subscribeBatch']);
		server = await createTestServer({
			handler: {
				...baseHooks,
				open(ws) { capturedWs = ws; },
				subscribe() { appSubscribeCalls++; return 'FORBIDDEN'; },
				subscribeBatch: pluginHooks.subscribeBatch
			},
			...options
		});
		const { ws, frames } = await connectClient(server.wsUrl);
		try {
			await expect.poll(() => capturedWs).not.toBeNull();
			expect(await subscribeAndAwait(ws, frames, 'private:single', 1))
				.toMatchObject({ type: 'subscribe-denied', topic: 'private:single', reason: 'FORBIDDEN' });
			ws.send(JSON.stringify({ type: 'subscribe-batch', topics: ['private:batch'], ref: 2 }));
			expect(await waitForAckTopic(frames, 2, 'private:batch'))
				.toMatchObject({ type: 'subscribe-denied', topic: 'private:batch', reason: 'FORBIDDEN' });
			expect(server.platform.subscribers('private:single')).toBe(0);
			expect(server.platform.subscribers('private:batch')).toBe(0);
			expect(appSubscribeCalls).toBe(0);

			// Server grants remain valid on both single and batch lanes.
			expect(await server.platform.subscribe(capturedWs, 'granted:room')).toBeNull();
			expect(await subscribeAndAwait(ws, frames, 'granted:room', 3))
				.toMatchObject({ type: 'subscribed', topic: 'granted:room' });
			ws.send(JSON.stringify({ type: 'subscribe-batch', topics: ['granted:room', 'private:second'], ref: 4 }));
			expect(await waitForAckTopic(frames, 4, 'granted:room'))
				.toMatchObject({ type: 'subscribed', topic: 'granted:room' });
			expect(await waitForAckTopic(frames, 4, 'private:second'))
				.toMatchObject({ type: 'subscribe-denied', topic: 'private:second', reason: 'FORBIDDEN' });
		} finally { ws.close(); }
	});

	it('lets an application subscribeBatch decide alongside a marked plugin subscribe hook', async () => {
		const { createTestServer } = await import('../src/testing.js');
		const { markSideEffectHooks } = await import('../src/subscriptions.js');
		const pluginHooks = markSideEffectHooks({ subscribe() {} }, ['subscribe']);
		server = await createTestServer({
			handler: {
				upgrade: () => ({ id: 1 }),
				subscribe: pluginHooks.subscribe,
				subscribeBatch(_ws, topics) {
					const denials = {};
					for (const topic of topics) if (topic.startsWith('private:')) denials[topic] = 'FORBIDDEN';
					return denials;
				}
			}
		});
		const { ws, frames } = await connectClient(server.wsUrl);
		try {
			expect(await subscribeAndAwait(ws, frames, 'public:ok', 1))
				.toMatchObject({ type: 'subscribed', topic: 'public:ok' });
			expect(await subscribeAndAwait(ws, frames, 'private:no', 2))
				.toMatchObject({ type: 'subscribe-denied', topic: 'private:no', reason: 'FORBIDDEN' });
			ws.send(JSON.stringify({ type: 'subscribe-batch', topics: ['public:batch', 'private:batch'], ref: 3 }));
			expect(await waitForAckTopic(frames, 3, 'public:batch'))
				.toMatchObject({ type: 'subscribed', topic: 'public:batch' });
			expect(await waitForAckTopic(frames, 3, 'private:batch'))
				.toMatchObject({ type: 'subscribe-denied', topic: 'private:batch', reason: 'FORBIDDEN' });
		} finally { ws.close(); }
	});

	it('defers unheld whole-session resume topics and requires grants for observer checks behind upgrade', async () => {
		const { createTestServer } = await import('../src/testing.js');
		let capturedWs = null;
		const resumeCalls = [];
		server = await createTestServer({
			handler: {
				upgrade: () => ({ id: 1 }),
				open(ws) { capturedWs = ws; },
				resume(_ws, { lastSeenSeqs }) {
					resumeCalls.push({ ...lastSeenSeqs });
				}
			}
		});
		const { ws, frames } = await connectClient(server.wsUrl);
		try {
			await expect.poll(() => capturedWs).not.toBeNull();
			// Observer check behind upgrade refuses ungranted topics and accepts granted ones.
			expect(await server.platform.checkSubscribe(capturedWs, 'private:obs', { requireGrant: true })).toBe('FORBIDDEN');
			expect(await server.platform.subscribe(capturedWs, 'granted:obs')).toBeNull();
			expect(await server.platform.checkSubscribe(capturedWs, 'granted:obs', { requireGrant: true })).toBeNull();

			// Whole-session resume serves only held topics immediately and defers unheld ones.
			ws.send(JSON.stringify({
				type: 'resume',
				sessionId: 'prev-session',
				lastSeenSeqs: { 'granted:obs': 2, 'unheld:secret': 5 }
			}));
			await expect.poll(() => frames.some((f) => f.type === 'resumed')).toBe(true);
			expect(resumeCalls).toEqual([{ 'granted:obs': 2 }]);
		} finally { ws.close(); }
	});
});

function waitForAckTopic(frames, ref, topic) {
	return new Promise((resolve) => {
		const started = Date.now();
		const poll = () => {
			const ack = frames.find((f) => (f.type === 'subscribed' || f.type === 'subscribe-denied') && f.ref === ref && f.topic === topic);
			if (ack) return resolve(ack);
			if (Date.now() - started > 2000) return resolve(null);
			setTimeout(poll, 5);
		};
		poll();
	});
}
