// A mounted canvas cursor follows connect().close() and the next connect(): the
// real worker runtime and the bundled client on one real server, which names the
// user of every socket from the URL. Worker and canvas are stand-ins.
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { attachCursorWorker } from '../src/plugins/cursor/cursor-worker.js';
import { createCursor } from '../src/plugins/cursor/server.js';
import { createPresence } from '../src/plugins/presence/server.js';
import { hasUWS } from './helpers/real-runtime.js';

const surface = () => ({ width: 0, height: 0, getContext: type => type === '2d' ? {
	clearRect() {}, beginPath() {}, arc() {}, fill() {}, drawImage() {}
} : null });
class WorkerScope {
	constructor() {
		this.port = { onmessage: null, postMessage: data => queueMicrotask(() => this.onmessage?.({ data })) };
		this.runtime = attachCursorWorker(this.port);
		workers.push(this);
	}
	postMessage(data) { queueMicrotask(() => this.port.onmessage({ data })); }
}
const canvas = () => ({
	clientWidth: 300, clientHeight: 150, scrollLeft: 0, scrollTop: 0,
	transferControlToOffscreen: vi.fn(surface), getContext: () => null
});

let workers, server, presence, sockets, closes, client, cursor, connection, stop;
const users = () => [...sockets].map(ws => ws.getUserData().id).sort();
const listed = () => presence.list('board').map(user => user.id).sort();
const wait = check => vi.waitFor(check, 5000);

beforeEach(async () => {
	workers = []; sockets = new Set(); closes = [];
	const cursors = createCursor({ throttle: 0, topicThrottle: 0 });
	presence = createPresence({ key: 'id' });
	const { createTestServer } = await import('../src/testing.js');
	server = await createTestServer({
		handler: {
			upgrade: ({ url }) => ({ id: new URL(url, 'http://x').searchParams.get('user') }),
			open: ws => { sockets.add(ws); },
			subscribe: (ws, topic, ctx) => presence.hooks.subscribe(ws, topic, ctx),
			message: (ws, ctx) => cursors.hooks.message(ws, ctx),
			close(ws, ctx) {
				sockets.delete(ws);
				closes.push(ctx.code);
				cursors.hooks.close(ws, ctx);
				presence.hooks.close(ws, ctx);
			}
		}
	});
	vi.stubGlobal('Worker', WorkerScope);
	vi.stubGlobal('OffscreenCanvas', class {});
	vi.stubGlobal('window', new EventTarget());
	vi.resetModules();
	client = await import('../src/client.js');
	({ cursor } = await import('../src/plugins/cursor/client.js'));
});
afterEach(async () => {
	stop?.();
	connection.close();
	for (const { runtime } of workers) runtime.handleMessage({ type: 'destroy' });
	await server.close();
	vi.unstubAllGlobals();
});

const signIn = user => { connection = client.connect({ url: server.wsUrl + '?user=' + user }); };
/** Mount a canvas for a user, next to another one whose cursor it shows. */
async function board(user, beforeMount = () => {}) {
	signIn(user);
	beforeMount();
	const surface = canvas();
	const handle = cursor('board', { canvas: surface, rendering: 'worker', mainThreadFeed: true });
	let feed;
	const stops = [client.on('board').subscribe(() => {}), handle.feed.subscribe(value => { feed = value; }), handle.mount()];
	const { WebSocket } = await import('ws');
	const other = new WebSocket(server.wsUrl + '?user=Eve');
	await new Promise(resolve => other.once('open', resolve));
	other.send(JSON.stringify({ type: 'subscribe', topic: 'board', ref: 1 }));
	await wait(() => expect(listed()).toContain('Eve'));
	other.send(JSON.stringify({ type: 'cursor-snapshot', topic: 'board' }));
	const move = () => other.send(JSON.stringify({ type: 'cursor', topic: 'board', data: { x: 1, y: 2 } }));
	stop = () => { for (const each of stops) each(); other.close(); };
	const shows = async (...expected) => {
		await wait(() => expect(users()).toEqual([...expected, 'Eve'].sort()));
		await wait(() => { move(); expect(feed.size).toBe(1); });
	};
	await shows(user, user);
	return { surface, shows, feed: () => feed };
}

(hasUWS ? it : it.skip)('ends the socket of the worker with close() and starts it as the next user', async () => {
	const { surface, shows, feed } = await board('Ann');
	await wait(() => expect(listed()).toEqual(['Ann', 'Eve']));
	connection.close();
	expect(feed().size).toBe(0);
	await wait(() => expect(users()).toEqual(['Eve']));
	expect(listed()).toEqual(['Eve']);
	expect(closes).toEqual([1005, 1005]);
	await new Promise(resolve => setTimeout(resolve, 100));
	expect(feed().size).toBe(0);

	signIn('Bob');
	await shows('Bob', 'Bob');
	expect(workers).toHaveLength(1);
	expect(surface.transferControlToOffscreen).toHaveBeenCalledTimes(1);
});

(hasUWS ? it : it.skip)('leaves the presence list at once with close({ leave: true }), also inside a grace window', async () => {
	presence = createPresence({ key: 'id', grace: 60_000 });
	await board('Ann');
	await wait(() => expect(listed()).toEqual(['Ann', 'Eve']));
	connection.close({ leave: true });
	await wait(() => expect(closes).toEqual([4410, 4410]));
	expect(listed()).toEqual(['Eve']);
});

(hasUWS ? it : it.skip)('starts again after the server refused both sockets for good', async () => {
	const { shows } = await board('Ann');
	for (const ws of sockets) if (ws.getUserData().id === 'Ann') ws.end(4403, 'logged_out');
	await wait(() => expect(users()).toEqual(['Eve']));
	connection.close();
	signIn('Ann');
	await shows('Ann', 'Ann');
});

(hasUWS ? it : it.skip).each(['the app closed', 'the server refused'])('follows a status subscriber that signs in before the canvas hears that %s', async how => {
	let next = null;
	const { shows } = await board('Ann', () => {
		// Subscribed before the canvas, as a layout does.
		client.status.subscribe(value => {
			if (value !== 'failed' || next === null) return;
			const user = next;
			next = null;
			connection.close();
			signIn(user);
		});
	});
	next = 'Bob';
	if (how === 'the app closed') connection.close();
	else for (const ws of sockets) if (ws.getUserData().id === 'Ann') ws.end(4403, 'logged_out');
	await shows('Bob', 'Bob');
	expect(listed()).toEqual(['Bob', 'Eve']);
	expect(workers).toHaveLength(1);
});

(hasUWS ? it : it.skip)('keeps the worker when only the main connection drops', async () => {
	const { shows } = await board('Ann');
	const worker = workers[0].runtime._ws;
	const [main] = [...sockets].filter(ws => ws.getUserData().id === 'Ann');
	main.close();
	await wait(() => expect(users()).toEqual(['Ann', 'Eve']));
	expect(workers[0].runtime._ws).toBe(worker);
	await shows('Ann', 'Ann');
	expect(workers[0].runtime._ws).toBe(worker);
}, 15_000);
