// A client that stops reading for a moment keeps its connection, and the server
// skips what no longer fits into its buffer. Once it reads again it has to learn
// that its data is old. Everybody else has to get every message in order.

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { HELLO_OK_CAP } from '../src/runtime/wire.js';
import { createSkippedEvents, RELAY_RESYNC_CAP } from '../src/runtime/utils/skipped-events.js';
import { WS_CAPS, WS_SUBSCRIPTIONS } from '../src/runtime/utils.js';
import { connectRealClient, REAL_BOOT_BUDGET_MS } from './helpers/real-runtime.js';
import { serverSurfaces } from './helpers/server-surfaces.js';

const text = 'x'.repeat(60_000);

describe.each(serverSurfaces)('a client that is too slow on %s', (_surface, boot) => {
	const clients = [];
	let server, decided = 0;
	beforeAll(async () => { server = await boot(); }, REAL_BOOT_BUDGET_MS);
	afterAll(async () => { for (const client of clients) client.close(); await server?.stop(); });

	async function join(caps, topics) {
		const client = await connectRealClient(server.wsUrl);
		clients.push(client);
		client.send({ type: 'hello', caps: [HELLO_OK_CAP, ...caps] });
		for (const [ref, topic] of topics.entries()) {
			client.send({ type: 'subscribe', topic, ref });
			expect(await client.waitFor((frame) => frame?.type === 'subscribed' && frame.topic === topic, 3000)).not.toBeNull();
		}
		server.platform.forEachSubscriber(topics[0], (ws) => { client.socket = ws; });
		client.numbers = [];
		client.notices = [];
		client.ws.on('message', (raw) => {
			const frame = JSON.parse(raw);
			if (frame.event === '__realtime.gap') client.notices.push(frame);
			if (frame.event === 'row') client.numbers.push(frame.data.n);
		});
		return client;
	}

	/** Resolves once the client has read all that was sent to it before this call. */
	async function caughtUp(client, topic) {
		const end = topic + ' end';
		client.send({ type: 'subscribe', topic: end, ref: 99 });
		await expect.poll(() => client.frames.some((raw) => raw.length < 500 && raw.includes(end)), { timeout: 20_000 }).toBe(true);
	}

	it('is told nothing when only a value that is sent again did not fit', async () => {
		const slow = await join([RELAY_RESYNC_CAP], ['latest']);
		const { socket } = slow;
		slow.ws.pause();
		for (let i = 0; i < 1000 && server.platform.bufferedAmount(socket) <= 1024 * 1024; i++) {
			server.platform.publish('latest', 'row', { n: i, text });
			await new Promise((resolve) => setImmediate(resolve));
		}
		server.platform.sendCoalesced(socket, { key: 'k', topic: 'latest', event: 'position', data: 7 });
		slow.ws.resume();
		await expect.poll(() => slow.frames.some((raw) => raw.length < 500 && raw.includes('"position"')), { timeout: 20_000 }).toBe(true);
		await caughtUp(slow, 'latest');
		expect(slow.notices).toEqual([]);
	}, 60_000);

	const kinds = {
		publish: (topic, data) => server.platform.publish(topic, 'row', data),
		publishBatched: (topic, data) => server.platform.publishBatched([{ topic, event: 'row', data }, { topic: topic + ' b', event: 'row', data: { n: data.n } }])
	};
	const cases = Object.keys(kinds).map((kind) => [kind, '']);
	it.each([...cases, ...cases.map(([kind]) => [kind, ' with a delivery policy'])])('is told what to load again after %s%s', async (kind, policy) => {
		if (policy && !decided) server.platform.authorizeDelivery(() => { decided++; return true; });
		const a = 'rows ' + kind + policy;
		const topics = [a, a + ' b', a + ' c'];
		const [slow, old, quick] = [await join([RELAY_RESYNC_CAP], topics), await join([], topics), await join([RELAY_RESYNC_CAP], topics)];
		for (const { ws } of [slow, old]) ws.pause();
		const buffered = () => [slow, old].map(({ socket }) => server.platform.bufferedAmount(socket));
		const each = kind === 'publish' ? 1 : 2;
		let n = 0, held = [];
		for (let skipped = 0; skipped < 20 && n < 2000; n++) {
			kinds[kind](a, { n, text });
			// A message that is skipped leaves the buffer as it was. With a policy that starts
			// at half the size, because the server also keeps each held message in parsed form.
			const before = held;
			held = buffered();
			if (held.every((bytes, i) => bytes > 0 && bytes === before[i])) skipped++;
			// The client that keeps up runs in this process too.
			if (n % 5 === 0) await expect.poll(() => quick.numbers.length, { timeout: 20_000 }).toBe((n + 1) * each);
		}
		// Small events that are skipped in one turn. The transport reports the first of them only.
		for (const topic of topics) server.platform.publish(topic, 'small', 1);
		await caughtUp(quick, a);
		for (const { ws } of [slow, old]) ws.resume();
		await expect.poll(() => slow.notices.length, { timeout: 20_000 }).toBe(3);
		await Promise.all([slow, old].map((client) => caughtUp(client, a)));

		expect(new Set(slow.numbers).size).toBeLessThan(n);
		expect(slow.notices.map(({ topic }) => topic).sort()).toEqual([...topics].sort());
		for (const { topic: _topic, ...notice } of slow.notices) {
			expect(notice).toEqual({ event: '__realtime.gap', data: { source: 'send-buffer', reason: 'overflow' }, j: 1 });
		}
		expect(old.notices).toEqual([]);
		expect(quick.notices).toEqual([]);
		expect(quick.numbers).toEqual(Array.from({ length: n * each }, (_, i) => Math.floor(i / each)));
	}, 60_000);
});

describe('the rounds of notices', () => {
	function setup(topics) {
		vi.useFakeTimers();
		const ws = {};
		const ud = { [WS_CAPS]: new Set([RELAY_RESYNC_CAP]), [WS_SUBSCRIPTIONS]: new Set(topics) };
		const sent = [];
		const events = createSkippedEvents((_ws, frame) => { if (setup.full) { events.lost(ws, ud); return 2; } sent.push(JSON.parse(frame).topic); return 1; });
		return { ws, ud, sent, events };
	}
	afterEach(() => { vi.useRealTimers(); setup.full = false; });

	it('come at most every ten seconds, less often while events are still lost, and stop with the connection', () => {
		const { ws, ud, sent, events } = setup(['rows']);
		const lose = () => { events.lost(ws, ud); events.resume(ws, ud); };
		const next = () => { const before = sent.length; const start = Date.now(); while (sent.length === before && Date.now() - start < 1e6) vi.advanceTimersByTime(1000); return (Date.now() - start) / 1000; };
		lose();
		expect(sent).toEqual(['rows']);
		const pauses = [];
		for (let i = 0; i < 7; i++) { lose(); pauses.push(next()); }
		expect(pauses).toEqual([10, 20, 40, 80, 160, 300, 300]);
		vi.advanceTimersByTime(300_000);
		lose();
		expect(sent).toHaveLength(9);
		lose();
		expect(next()).toBe(10);
		lose();
		events.closed(ws);
		vi.advanceTimersByTime(1e6);
		expect(sent).toHaveLength(10);
	});

	it('go on after a refusal where they stopped, 500 at a time, and leave out system topics and topics left since', () => {
		const topics = Array.from({ length: 1100 }, (_, i) => 'rows ' + i);
		const { ws, ud, sent, events } = setup([...topics, '__presence:rows']);
		events.lost(ws, ud);
		setup.full = true;
		events.resume(ws, ud);
		vi.advanceTimersByTime(60_000);
		expect(sent).toEqual([]);
		setup.full = false;
		ud[WS_SUBSCRIPTIONS].delete('rows 0');
		events.resume(ws, ud);
		expect(sent).toHaveLength(500);
		vi.advanceTimersByTime(5);
		expect(sent.sort()).toEqual(topics.slice(1).sort());
		vi.advanceTimersByTime(1e6);
		expect(sent).toHaveLength(1099);
	});

	it('are noted without a call on the socket, which is in the middle of a publish', () => {
		const untouchable = new Proxy({}, { get(_target, name) { throw new Error('read ' + String(name)); }, set() { throw new Error('written'); } });
		const events = createSkippedEvents(() => { throw new Error('sent'); });
		const ud = { [WS_CAPS]: new Set([RELAY_RESYNC_CAP]), [WS_SUBSCRIPTIONS]: new Set(['rows']) };
		for (let i = 0; i < 3; i++) events.lost(untouchable, ud);
		events.lost(untouchable, null);
	});

	it('count a connection once whose notice is refused without another loss', () => {
		const spread = [];
		let full = true;
		const events = createSkippedEvents((_ws, frame) => { if (full) return 2; spread.push(JSON.parse(frame).j); return 1; });
		const ud = { [WS_CAPS]: new Set([RELAY_RESYNC_CAP]), [WS_SUBSCRIPTIONS]: new Set(['rows']) };
		const slow = () => { const ws = {}; events.lost(ws, ud); events.resume(ws, ud); return ws; };
		// Both end behind frames that a delivery policy holds.
		for (const ws of [slow(), slow()]) events.closed(ws);
		full = false;
		slow();
		expect(spread).toEqual([1]);
	});

	it('spread the reloads over a millisecond for each connection that waits', () => {
		vi.useFakeTimers();
		const spread = [];
		const events = createSkippedEvents((_ws, frame) => { spread.push(JSON.parse(frame).j); return 1; });
		const ud = { [WS_CAPS]: new Set([RELAY_RESYNC_CAP]), [WS_SUBSCRIPTIONS]: new Set(['rows']) };
		const sockets = Array.from({ length: 2100 }, () => ({}));
		for (const ws of sockets) events.lost(ws, ud);
		events.closed(sockets.pop());
		for (const ws of sockets) events.resume(ws, ud);
		expect([spread[0], spread[100], spread.at(-1)]).toEqual([2000, 1999, 1]);
	});
});
