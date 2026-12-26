// A page of the app is left while its WebSocket stays open: the cursor leaves the
// screens of the others and the room's cursor and presence traffic ends.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import * as handler from './fixture/src/hooks.ws.plugin-taps.js';
import { connectRealClient, hasUWS, startRealRuntime } from './helpers/real-runtime.js';
import { bootViteDev } from './helpers/vite-dev.js';
import { createCanvas, createWorkerClass } from './helpers/cursor-canvas.js';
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
		let client, cursors, users, sent, received, main, workers, knowsFeed, tab;
		beforeEach(async () => {
			sent = []; received = []; workers = []; knowsFeed = true;
			const { WebSocket } = await import('ws');
			vi.stubGlobal('WebSocket', class extends WebSocket {
				constructor(url, protocols) {
					super(url, protocols);
					// The socket of a cursor worker names its lane.
					this.page = protocols === undefined;
					if (!this.page) return;
					main = this;
					this.addEventListener('message', ({ data }) => received.push(typeof data === 'string' ? JSON.parse(data).topic : 'binary'));
				}
				send(data) {
					if (this.page && typeof data === 'string') {
						const frame = JSON.parse(data);
						sent.push(frame);
						// What a server without this field makes of the frame.
						if (!knowsFeed) data = JSON.stringify({ ...frame, feed: undefined });
					}
					super.send(data);
				}
			});
			vi.stubGlobal('window', new EventTarget());
			vi.stubGlobal('document', tab = Object.assign(new EventTarget(), { hidden: false }));
			vi.stubGlobal('Worker', createWorkerClass(workers));
			vi.stubGlobal('OffscreenCanvas', class {});
			vi.resetModules();
			client = await import('../src/client.js');
			cursors = await import('../src/plugins/cursor/client.js');
			({ presence: users } = await import('../src/plugins/presence/client.js'));
			client.connect({ url: server.url, reconnectInterval: 20 });
		});
		afterEach(() => {
			client.connect().close();
			for (const worker of workers) worker.terminate();
			vi.unstubAllGlobals();
		});
		const lists = (topic, options) => [cursors.cursor(topic, options), users(topic, options)];
		/** Show the two lists of a room. */
		function read([shown, members]) {
			const seen = {};
			const stops = [
				shown.subscribe(value => { seen.cursors = value; }),
				members.subscribe(value => { seen.users = value; })
			];
			return { seen, leave: () => { for (const stop of stops) stop(); } };
		}
		/** The page of one room: its cursors and its user list. */
		const open = (topic, options) => read(lists(topic, options));
		const show = visible => {
			tab.hidden = !visible;
			tab.dispatchEvent(new Event('visibilitychange'));
		};
		const released = () => sent.filter(frame => frame.type.startsWith('unsubscribe')).map(frame => frame.topic).sort();
		/** Requests to move without the frames. */
		const frameless = () => sent.filter(frame => frame.feed === false);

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

		it('ends the traffic of a page that was loaded in the room, and does so once', async () => {
			const topic = newRoom(), taps = ['__cursor:' + topic, '__presence:' + topic];
			client.connect().close();
			const room = client.on(topic).subscribe(() => {}), page = open(topic);
			onTestFinished(room);
			// On a new connection both stores wait for the answer to the subscribe of the room.
			client.connect({ url: server.url, reconnectInterval: 20 });
			await wait(() => expect(sent.filter(frame => frame.type.endsWith('-snapshot'))).toHaveLength(2));
			page.leave();
			await wait(() => expect(released()).toEqual(taps));
			// A list that comes and goes in a hidden tab asks for nothing, so it has nothing to give back.
			show(false);
			open(topic).leave();
			await sleep(1300);
			expect(released()).toEqual(taps);
		}, 20_000);

		it('keeps everything when the page is mounted again within a second', async () => {
			const topic = newRoom(), peer = await watch(topic);
			const page = open(topic);
			cursors.move(topic, { x: 5, y: 5 });
			await wait(() => expect(peer.events(topic, 'join')).toHaveLength(1));
			page.leave();
			await sleep(300);
			const again = open(topic);
			cursors.move(topic, { x: 6, y: 5 });
			await wait(() => expect(again.seen.cursors.size).toBe(1));
			await sleep(1200);
			expect([released(), frameless(), peer.events(topic, 'remove')]).toEqual([[], [], []]);
		});

		describe('when the last reader of the topic itself goes', () => {
			it.each(['cursors and users', 'cursors', 'users'])('keeps the list of %s', async which => {
				const topic = newRoom(), peer = await watch(topic);
				const room = client.on(topic).subscribe(() => {}), stores = lists(topic), seen = {};
				if (which.startsWith('cursors')) onTestFinished(stores[0].subscribe(value => { seen.cursors = value; }));
				if (which.endsWith('users')) onTestFinished(stores[1].subscribe(value => { seen.users = value; }));
				await wait(() => {
					peer.move(topic, 1);
					expect([seen.cursors?.size ?? 1, seen.users?.length ?? 1]).toEqual([1, 1]);
				});

				// Read again at once: the page never leaves the topic.
				room();
				const again = client.on(topic).subscribe(() => {});
				await sleep(50);
				expect(released()).toEqual([]);

				again();
				await wait(() => expect(released()).toEqual([topic]));
				peer.send({ type: 'presence-join', topic });
				await wait(() => {
					peer.move(topic, 2);
					if (seen.cursors) expect([...seen.cursors.values()][0]?.data.x).toBe(2);
					if (seen.users) expect(seen.users.length).toBe(2);
				});
				if (!seen.cursors) return;
				cursors.move(topic, { x: 7, y: 5 });
				await wait(() => expect(peer.events(topic, 'update').some(frame => frame.data.data.x === 7)).toBe(true));
			});

			it('does not give a list back that the hook now refuses, until the page reads the topic again', async () => {
				const topic = newRoom(), peer = await watch(topic);
				const room = client.on(topic).subscribe(() => {});
				let shown;
				onTestFinished(cursors.cursor(topic).subscribe(value => { shown = value; }));
				const x = () => [...shown.values()][0]?.data.x;
				await wait(() => { peer.move(topic, 1); expect(x()).toBe(1); });
				peer.send({ type: 'hold', topic });
				await sleep(50);
				room();
				await wait(() => expect(received.filter(name => name === 'rpc')).toHaveLength(1));
				peer.send({ type: 'release', topic, answer: false });
				await sleep(50);
				peer.move(topic, 2);
				await sleep(300);
				expect(x()).toBe(1);
				onTestFinished(client.on(topic).subscribe(() => {}));
				await wait(() => { peer.move(topic, 3); expect(x()).toBe(3); });
			});
		});

		// A component reads its store when it shows the list: long after it asked for
		// the store, or again after the list was closed.
		it.each([
			['later', 'visible'], ['a second time', 'visible'], ['later', 'hidden'], ['a second time', 'hidden']
		])('keeps lists that are read %s when another reader of the room goes in a %s tab', async (first, state) => {
			const topic = newRoom(), peer = await watch(topic), stores = lists(topic);
			if (first === 'later') await sleep(0);
			else read(stores).leave();
			const page = read(stores);
			await wait(() => { peer.move(topic, 1); expect(page.seen.cursors.size).toBe(1); });
			show(state === 'visible');
			open(topic).leave();
			await sleep(1300);
			expect(released()).toEqual([]);
			peer.move(topic, 2);
			peer.send({ type: 'presence-join', topic });
			await wait(() => expect([[...page.seen.cursors.values()][0].data.x, page.seen.users.length]).toEqual([2, 1]));
		}, 20_000);

		it('shows the user of a page that only draws on a canvas in a worker, and sends the page no frames', async () => {
			const topic = newRoom(), tap = '__cursor:' + topic, peer = await watch(topic);
			const canvases = [1, 2].map(() => cursors.cursor(topic, { canvas: createCanvas(), rendering: 'worker', mainThreadFeed: true }));
			const [first, last] = canvases.map(handle => handle.mount());
			let feed;
			const stopFeed = canvases[1].feed.subscribe(value => { feed = value; });
			onTestFinished(() => { stopFeed(); first(); last(); });
			const moves = event => wait(() => {
				cursors.move(topic, { x: 5, y: 5 });
				expect(peer.events(topic, event).length).toBeGreaterThan(0);
			});
			await moves('join');
			await wait(() => { peer.move(topic, 1); expect(feed.size).toBe(2); });
			const [{ data: { key } }] = peer.events(topic, 'join').filter(frame => frame.data.key === canvases[0].self);

			main.close();
			await wait(() => expect(peer.events(topic, 'remove')).toHaveLength(1));
			expect(peer.events(topic, 'remove')[0].data.key).toBe(key);
			peer.frames.length = 0;
			await moves('join');
			// Its own key is all the page gets: when it asks, and with its first move.
			expect(received.filter(name => name === 'binary' || name === tap)).toEqual([tap, tap, tap, tap]);

			first();
			await sleep(1300);
			expect(peer.events(topic, 'remove')).toEqual([]);
			last();
			await wait(() => expect(peer.events(topic, 'remove')).toHaveLength(1));
			expect(main.readyState).toBe(1);
		});

		it.each([['list', 'canvas'], ['canvas', 'list']])('keeps the cursor when the %s of the page goes and its %s stays', async goes => {
			const topic = newRoom(), peer = await watch(topic);
			const list = open(topic), canvas = cursors.cursor(topic, { canvas: createCanvas(), rendering: 'worker' }).mount();
			await wait(() => {
				cursors.move(topic, { x: 5, y: 5 });
				expect(peer.events(topic, 'join')).toHaveLength(1);
			});
			const [first, last] = goes === 'list' ? [list.leave, canvas] : [canvas, list.leave];
			first();
			for (let i = 0; i < 13; i++) {
				cursors.move(topic, { x: i, y: 5 });
				await sleep(100);
			}
			expect([released().includes('__cursor:' + topic), peer.events(topic, 'remove')]).toEqual([goes === 'list', []]);
			last();
			await wait(() => expect(peer.events(topic, 'remove')).toHaveLength(1));
		});

		/** Move for longer than a page keeps what it gives back. */
		async function goOnMoving(topic) {
			for (let i = 0; i < 15; i++) {
				cursors.move(topic, { x: 100 + i, y: 5 });
				await sleep(100);
			}
		}

		it.each([
			['knows', 'nothing else', true], ['does not know', 'nothing else', false],
			['knows', 'a canvas', true], ['does not know', 'a canvas', false]
		])('lets a page go on moving without its list of cursors, on a server that %s how to leave the frames out (it still shows %s)', async (_, rest, knows) => {
			knowsFeed = knows;
			const topic = newRoom(), peer = await watch(topic);
			const canvas = rest === 'a canvas' ? cursors.cursor(topic, { canvas: createCanvas(), rendering: 'worker' }).mount() : () => {};
			const list = open(topic);
			await wait(() => {
				cursors.move(topic, { x: 5, y: 5 });
				expect(peer.events(topic, 'join')).toHaveLength(1);
			});
			list.leave();
			await goOnMoving(topic);
			await wait(() => expect(peer.events(topic, 'update').at(-1).data.data.x).toBe(114));
			expect(peer.events(topic, 'remove')).toEqual([]);
			received.length = 0;
			peer.move(topic, 1);
			await wait(() => expect(peer.events(topic, 'update').at(-1).data.data.x).toBe(1));
			await sleep(100);
			// The dev server sends the frames as JSON.
			expect(received.includes('binary') || received.includes('__cursor:' + topic)).toBe(!knows);

			// The cursor goes with the last thing on the page that shows the topic.
			if (rest === 'a canvas') canvas();
			else {
				const again = open(topic);
				await wait(() => expect(again.seen.cursors.size).toBe(2));
				again.leave();
			}
			await wait(() => expect(peer.events(topic, 'remove')).toHaveLength(1));
		}, 20_000);

		const mountCanvas = topic => cursors.cursor(topic, { canvas: createCanvas(), rendering: 'worker' }).mount();

		it.each(['list', 'canvas'])('lets a page move whose %s goes and whose canvas comes within a second, on a server that does not know how to leave the frames out', async first => {
			knowsFeed = false;
			const topic = newRoom(), peer = await watch(topic);
			const leave = first === 'list' ? open(topic).leave : mountCanvas(topic);
			await wait(() => {
				cursors.move(topic, { x: 5, y: 5 });
				expect(peer.events(topic, 'join')).toHaveLength(1);
			});
			leave();
			await sleep(300);
			const unmount = mountCanvas(topic);
			await goOnMoving(topic);
			await wait(() => expect(peer.events(topic, 'update').at(-1)?.data.data.x).toBe(114));
			expect(peer.events(topic, 'remove')).toEqual([]);
			expect(frameless()).toHaveLength(first === 'canvas' ? 2 : 1);
			unmount();
			await wait(() => expect(peer.events(topic, 'remove')).toHaveLength(1));
		}, 20_000);

		it.each(['visible', 'hidden'])('lets a page move whose list goes just before it reconnects in a %s tab to a server that does not know how to leave the frames out', async state => {
			const topic = newRoom(), peer = await watch(topic);
			const unmount = mountCanvas(topic), list = open(topic), dropped = main;
			await wait(() => {
				cursors.move(topic, { x: 5, y: 5 });
				expect(peer.events(topic, 'join')).toHaveLength(1);
			});
			list.leave();
			show(state === 'visible');
			knowsFeed = false;
			main.close();
			await wait(() => expect([main === dropped, main.readyState]).toEqual([false, 1]));
			show(true);
			await wait(() => expect(peer.events(topic, 'remove')).toHaveLength(1));
			await goOnMoving(topic);
			await wait(() => expect(peer.events(topic, 'update').at(-1)?.data.data.x).toBe(114));
			unmount();
			await wait(() => expect(peer.events(topic, 'remove')).toHaveLength(2));
		}, 20_000);

		it.each([
			['within a second after the list', false], ['before the server has answered the move after the list', true]
		])('gives the frames back when a canvas comes %s', async (_, moves) => {
			const topic = newRoom(), peer = await watch(topic);
			const list = open(topic);
			await wait(() => {
				cursors.move(topic, { x: 5, y: 5 });
				expect(peer.events(topic, 'join')).toHaveLength(1);
			});
			list.leave();
			if (moves) cursors.move(topic, { x: 6, y: 5 });
			else await sleep(300);
			const unmount = mountCanvas(topic);
			await wait(() => expect(released()).toContain('__cursor:' + topic));
			expect(peer.events(topic, 'remove')).toEqual([]);
			unmount();
			await wait(() => expect(peer.events(topic, 'remove')).toHaveLength(1));
		}, 20_000);

		// A store that is mounted in a hidden tab does not ask for its topic until
		// the tab is shown, so it has to know that the page holds it already.
		describe('in a hidden tab', () => {
			/** Another user who sees the cursor of this page, which has `page` open. */
			async function moving(topic, mount = open) {
				const peer = await watch(topic), page = mount(topic);
				await wait(() => {
					cursors.move(topic, { x: 5, y: 5 });
					expect(peer.events(topic, 'join')).toHaveLength(1);
				});
				return { peer, page };
			}

			it.each([
				['is mounted again for a moment', async (page, topic) => {
					page.leave();
					await sleep(300);
					show(false);
					open(topic).leave();
				}],
				['is mounted twice and first loses the store that asked', async (page, topic) => {
					show(false);
					const second = open(topic, { maxAge: 60_000 });
					page.leave();
					second.leave();
				}]
			])('gives the topics of a page back that %s', async (_, leave) => {
				const topic = newRoom(), { peer, page } = await moving(topic);
				await leave(page, topic);
				await wait(() => expect(released()).toEqual(['__cursor:' + topic, '__presence:' + topic]));
				await wait(() => expect(peer.events(topic, 'remove')).toHaveLength(1));
			}, 20_000);

			it.each(['goes again', 'stays until the tab is shown'])('gives the frames back when a canvas follows the list and %s', async then => {
				const topic = newRoom(), { peer, page } = await moving(topic);
				page.leave();
				await sleep(300);
				show(false);
				const unmount = mountCanvas(topic);
				if (then === 'goes again') unmount();
				else show(true);
				await wait(() => expect(released()).toContain('__cursor:' + topic));
				if (then !== 'goes again') {
					expect(peer.events(topic, 'remove')).toEqual([]);
					unmount();
				}
				await wait(() => expect(peer.events(topic, 'remove')).toHaveLength(1));
			}, 20_000);

			it('lets a page go on moving after another list came and went', async () => {
				const topic = newRoom(), { peer, page } = await moving(topic);
				page.leave();
				await wait(() => expect(peer.events(topic, 'remove')).toHaveLength(1));
				show(false);
				open(topic).leave();
				show(true);
				await wait(() => {
					cursors.move(topic, { x: 7, y: 5 });
					expect(peer.events(topic, 'join')).toHaveLength(2);
				});
			}, 20_000);

			it('keeps the cursor when the list goes and the canvas has not asked for its topic yet', async () => {
				const topic = newRoom(), { peer, page } = await moving(topic);
				// The answer to an earlier canvas says nothing about the next one.
				mountCanvas(topic)();
				await wait(() => expect(released()).toEqual(['__cursor:__move:' + topic]));
				show(false);
				const unmount = mountCanvas(topic);
				onTestFinished(unmount);
				page.leave();
				await sleep(1300);
				expect([released().includes('__cursor:' + topic), peer.events(topic, 'remove')]).toEqual([false, []]);
			}, 20_000);

			it.each([
				['comes for a moment after the canvas', async (unmount, topic) => {
					unmount();
					await sleep(300);
					show(false);
					open(topic).leave();
				}],
				['comes beside the canvas and outlives it', async (unmount, topic) => {
					show(false);
					const list = open(topic);
					unmount();
					list.leave();
				}]
			])('gives back what a server that does not know how to leave the frames out sent for a canvas, when a list %s', async (_, leave) => {
				knowsFeed = false;
				const topic = newRoom(), { peer, page } = await moving(topic, mountCanvas);
				await leave(page, topic);
				await wait(() => expect(released()).toContain('__cursor:' + topic));
				await wait(() => expect(peer.events(topic, 'remove')).toHaveLength(1));
			}, 20_000);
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
