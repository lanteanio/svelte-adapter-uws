// A page of the app is left while its WebSocket stays open: the cursor leaves the
// screens of the others and the room's cursor and presence traffic ends.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import * as handler from './fixture/src/hooks.ws.plugin-taps.js';
import { connectRealClient, hasUWS, startRealRuntime } from './helpers/real-runtime.js';
import { bootViteDev } from './helpers/vite-dev.js';
import { createPresence } from '../src/plugins/presence/server.js';

const surfaces = [
	...(hasUWS ? [
		['built production', async () => {
			const runtime = await startRealRuntime({ variant: 'plugintaps' });
			return { url: runtime.wsUrl, stop: () => runtime.stop() };
		}],
		['createTestServer', async () => {
			const { createTestServer } = await import('../src/testing.js');
			const server = await createTestServer({ handler, authorizeWireSubscribe: false });
			return { url: server.wsUrl, stop: () => server.close() };
		}]
	] : []),
	['Vite dev', async () => {
		const dev = await bootViteDev({ handler: { ...handler }, pluginOptions: { allowedOrigins: '*', authorizeWireSubscribe: false } });
		return { url: 'ws://127.0.0.1:' + dev.port + '/ws', stop: () => dev.close() };
	}]
];

const wait = (check, ms = 4000) => vi.waitFor(check, { timeout: ms, interval: 10 });
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

describe.each(surfaces)('leaving a page with an open socket on %s', (name, start) => {
	let server, peers, room = 0;
	beforeAll(async () => { server = await start(); }, 400_000);
	afterAll(() => server?.stop());
	beforeEach(() => { peers = []; });
	afterEach(() => { for (const peer of peers) peer.close(); });
	const newRoom = () => 'left-' + ++room;

	/** Another user, who watches the cursors of `topics`. */
	async function watch(...topics) {
		const peer = await connectRealClient(server.url);
		peers.push(peer);
		const parsed = () => peer.frames.map(raw => JSON.parse(raw));
		peer.events = (topic, event) => parsed().filter(frame => frame.topic === '__cursor:' + topic && frame.event === event);
		peer.move = (topic, x) => peer.send({ type: 'cursor', topic, data: { x, y: 0 } });
		for (const topic of topics) {
			peer.send({ type: 'cursor-snapshot', topic });
			await wait(() => expect(peer.events(topic, 'bulk')).toHaveLength(1));
		}
		return peer;
	}

	it.each(['detach', 'an unsubscribe of the tap', 'an unsubscribe of the base topic'])('takes the cursor off that topic only with %s', async how => {
		const left = newRoom(), kept = newRoom();
		const peer = await watch(left, kept), mover = await watch(left, kept);
		if (how.includes('base')) {
			mover.send({ type: 'subscribe', topic: left, ref: 1 });
			await wait(() => expect(mover.frames.some(raw => raw.includes('"subscribed"'))).toBe(true));
		}
		for (const topic of [left, kept]) mover.move(topic, 7);
		await wait(() => expect(peer.events(kept, 'update')).toHaveLength(1));

		if (how === 'detach') mover.send({ type: 'leave', topic: left });
		else mover.send({ type: 'unsubscribe', topic: (how.includes('base') ? '' : '__cursor:') + left });
		await wait(() => expect(peer.events(left, 'remove')).toHaveLength(1));
		mover.move(left, 8);
		mover.move(kept, 9);
		await wait(() => expect(peer.events(kept, 'update')).toHaveLength(2));

		const late = await watch(left, kept);
		expect([late.events(left, 'catalog')[0].data, late.events(kept, 'catalog')[0].data.length]).toEqual([[], 1]);
		expect([peer.events(left, 'remove').length, peer.events(left, 'update').length, peer.events(kept, 'remove').length]).toEqual([1, 1, 0]);
	});

	it.each([
		['is dropped when the page gives the channel back', 'unsubscribe', '__presence:', 0],
		['still comes when only the member leaves', 'presence-leave', '', 1]
	])('a presence snapshot that waits for its authorization %s', async (how, type, prefix, states) => {
		const topic = newRoom(), page = await connectRealClient(server.url);
		peers.push(page);
		const count = name => page.frames.map(raw => JSON.parse(raw)).filter(frame => frame.topic === '__presence:' + name && frame.event === 'state').length;
		if (type === 'presence-leave') {
			page.send({ type: 'presence-join', topic });
			await wait(() => expect(count(topic)).toBe(1));
			page.frames.length = 0;
		}
		page.send({ type: 'hold', topic });
		page.send({ type: 'presence-snapshot', topic });
		await wait(() => expect(page.frames.some(raw => raw.includes('"waiting"'))).toBe(true));
		page.send({ type, topic: prefix + topic });
		page.send({ type: 'release', topic, answer: true });
		const after = newRoom();
		page.send({ type: 'presence-snapshot', topic: after });
		await wait(() => expect(count(after)).toBe(1));
		expect(count(topic)).toBe(states);
	});

	describe('with the bundled client', () => {
		let client, cursors, users, sent, received;
		beforeEach(async () => {
			sent = []; received = [];
			const { WebSocket } = await import('ws');
			vi.stubGlobal('WebSocket', class extends WebSocket {
				constructor(url) {
					super(url);
					this.addEventListener('message', ({ data }) => received.push(typeof data === 'string' ? JSON.parse(data).topic : 'binary'));
				}
				send(data) {
					if (typeof data === 'string') sent.push(JSON.parse(data));
					super.send(data);
				}
			});
			vi.stubGlobal('window', new EventTarget());
			vi.resetModules();
			client = await import('../src/client.js');
			cursors = await import('../src/plugins/cursor/client.js');
			({ presence: users } = await import('../src/plugins/presence/client.js'));
			client.connect({ url: server.url });
		});
		afterEach(() => {
			client.connect().close();
			vi.unstubAllGlobals();
		});
		/** The page of one room: its cursors and its user list. */
		function open(topic, options) {
			const seen = {};
			const stops = [
				cursors.cursor(topic, options).subscribe(value => { seen.cursors = value; }),
				users(topic, options).subscribe(value => { seen.users = value; })
			];
			return { seen, leave: () => { for (const stop of stops) stop(); } };
		}
		const released = () => sent.filter(frame => frame.type.startsWith('unsubscribe')).map(frame => frame.topic).sort();

		it('takes the cursor away and ends the traffic of the room', async () => {
			const topic = newRoom(), peer = await watch(topic);
			const page = open(topic), other = open(topic, { maxAge: 60_000 }), signal = client.on('__signal:ann').subscribe(() => {});
			peer.move(topic, 1);
			await wait(() => expect(page.seen.cursors.size).toBe(1));
			cursors.move(topic, { x: 5, y: 5 });
			await wait(() => expect(peer.events(topic, 'join')).toHaveLength(2));

			other.leave();
			signal();
			await sleep(1300);
			expect([released(), peer.events(topic, 'remove')]).toEqual([[], []]);

			page.leave();
			await wait(() => expect(peer.events(topic, 'remove')).toHaveLength(1));
			await wait(() => expect(released()).toEqual(['__cursor:' + topic, '__presence:' + topic]));
			// The server handles frames in order, so its answer comes after both.
			// This topic has no presence, whose frames would count as traffic here.
			const probe = 'plain-' + topic, stop = client.on(probe).subscribe(() => {});
			onTestFinished(() => stop());
			await wait(() => expect(received).toContain(probe));
			received.length = 0;
			peer.move(topic, 2);
			const newcomer = await connectRealClient(server.url);
			peers.push(newcomer);
			newcomer.send({ type: 'subscribe', topic, ref: 1 });
			await wait(() => expect(newcomer.frames.some(raw => raw.includes('"__presence:' + topic))).toBe(true));
			await wait(() => expect(peer.events(topic, 'update').at(-1).data.data.x).toBe(2));
			await sleep(100);
			expect(received.filter(name => name === 'binary' || name?.endsWith(topic))).toEqual([]);
		});

		it('keeps everything when the page is mounted again within a second', async () => {
			const topic = newRoom(), peer = await watch(topic);
			const page = open(topic);
			cursors.move(topic, { x: 5, y: 5 });
			await wait(() => expect(peer.events(topic, 'join')).toHaveLength(1));
			page.leave();
			await sleep(300);
			const again = open(topic);
			await wait(() => expect(again.seen.cursors.size).toBe(1));
			await sleep(1200);
			expect([released(), peer.events(topic, 'remove')]).toEqual([[], []]);
		});

		it('lets a page that shows no cursors any more go on moving its own', async () => {
			const topic = newRoom(), peer = await watch(topic);
			const page = open(topic);
			cursors.move(topic, { x: 5, y: 5 });
			await wait(() => expect(peer.events(topic, 'join')).toHaveLength(1));
			page.leave();
			await wait(() => expect(peer.events(topic, 'remove')).toHaveLength(1));
			await wait(() => {
				cursors.move(topic, { x: 6, y: 6 });
				expect(peer.events(topic, 'join')).toHaveLength(2);
			});
		});
	});
});

(hasUWS ? it : it.skip)('releases a presence tap again after an earlier observer gave it back', async () => {
	const presence = createPresence({ key: 'id', maxConnections: 1, select: data => ({ id: data.id }) });
	onTestFinished(() => presence.clear());
	const { createTestServer } = await import('../src/testing.js');
	const sockets = [];
	const server = await createTestServer({ authorizeWireSubscribe: false, handler: {
		upgrade: () => ({ id: 'user-' + sockets.length }),
		open(ws) { sockets.push(ws); },
		message: (ws, ctx) => { presence.hooks.message(ws, ctx); }
	} });
	const clients = [await connectRealClient(server.wsUrl), await connectRealClient(server.wsUrl)];
	try {
		await wait(() => expect(sockets).toHaveLength(2));
		const [first, second] = sockets, tap = '__presence:room';
		clients[0].send({ type: 'presence-snapshot', topic: 'room' });
		await wait(() => expect(first.isSubscribed(tap)).toBe(true));
		clients[0].send({ type: 'unsubscribe', topic: tap });
		await wait(() => expect(first.isSubscribed(tap)).toBe(false));

		presence.join(first, 'room', server.platform);
		expect(first.isSubscribed(tap)).toBe(true);
		presence.join(second, 'room', server.platform);
		expect([first.isSubscribed(tap), second.isSubscribed(tap)]).toEqual([false, true]);
	} finally {
		for (const client of clients) client.close();
		await server.close();
	}
});
