// The client/core entry against a real WebSocket server: reserved JSON events
// without the topic runtime, on the connection every other entry shares.
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { WebSocketServer } from 'ws';

let server, url, core, peers;
beforeEach(async () => {
	vi.resetModules();
	peers = [];
	server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
	server.on('connection', socket => {
		peers.push(socket);
		socket.frames = [];
		socket.on('message', bytes => socket.frames.push(JSON.parse(bytes)));
	});
	await new Promise(resolve => server.once('listening', resolve));
	const address = '127.0.0.1:' + server.address().port;
	url = 'ws://' + address + '/ws';
	vi.stubGlobal('window', { location: { protocol: 'http:', host: address } });
	core = await import('../src/client-core.js');
});
afterEach(async () => {
	core.getCoreConnection().close();
	for (const socket of server.clients) socket.terminate();
	await new Promise(resolve => server.close(resolve));
	vi.unstubAllGlobals(); vi.restoreAllMocks();
});
const peer = async (count = 1) => {
	await expect.poll(() => peers.at(-1)?.frames.length > 0 && peers.length, { timeout: 5000 }).toBe(count);
	return peers.at(-1);
};
const send = (socket, frame) => socket.send(JSON.stringify(frame));
const rpc = (event, data) => ({ topic: '__rpc', event, data });

it('delivers replies, batches and notices in order, also after a reconnect, until disposed', async () => {
	const connection = core.connectCore({ url, reconnectInterval: 20 });
	const seen = [], notices = [], throwing = vi.fn(() => { throw new Error('handler fixture'); });
	vi.spyOn(console, 'warn').mockImplementation(() => {});
	core.onReservedEvent('__rpc', throwing);
	const stop = core.onReservedEvent('__rpc', event => seen.push([event.event, event.data]));
	core.onReservedEvent('__realtime', event => notices.push(event.event));
	const socket = await peer();
	connection.send({ type: 'rpc', id: 1 });
	await expect.poll(() => socket.frames.at(-1)).toEqual({ type: 'rpc', id: 1 });
	send(socket, rpc('1', { ok: true }));
	send(socket, rpc('2', { ok: false, code: 'NO' }));
	send(socket, { type: 'batch', events: [rpc('3', 3), { topic: '__realtime', event: 'protocol-stale', data: null }] });
	send(socket, { type: 'batch', topic: '__rpc', events: [{ event: '4', data: 4 }, { event: '5', data: 5 }] });
	await expect.poll(() => seen).toEqual([['1', { ok: true }], ['2', { ok: false, code: 'NO' }], ['3', 3], ['4', 4], ['5', 5]]);
	expect(notices).toEqual(['protocol-stale']);
	expect(throwing).toHaveBeenCalledTimes(5);
	expect(socket.frames.map(frame => frame.type)).toEqual(['hello', 'rpc']);

	socket.terminate();
	const next = await peer(2);
	send(next, rpc('6', 6));
	await expect.poll(() => seen.length).toBe(6);
	stop(); stop();
	send(next, rpc('7', 7));
	send(next, { topic: '__realtime', event: 'last' });
	await expect.poll(() => notices.at(-1)).toBe('last');
	expect(seen).toHaveLength(6);
});

it('opens nothing by itself and follows a configured connection and its replacement', async () => {
	const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
	const seen = [];
	core.onReservedEvent('__rpc', event => seen.push(event.data));
	const first = core.connectCore({ url: url + '?configured' });
	expect(warn).not.toHaveBeenCalled();
	expect(core.getCoreConnection()).toBe(first);
	send(await peer(), rpc('1', 1));
	await expect.poll(() => seen).toEqual([1]);
	first.close();
	expect(core.getCoreConnection()).toBe(first);
	core.connectCore({ url });
	send(await peer(2), rpc('2', 2));
	await expect.poll(() => seen).toEqual([1, 2]);
});

it('shares its socket with a topic runtime that is loaded later, each event once', async () => {
	const seen = [];
	const connection = core.getCoreConnection();
	core.onReservedEvent('__rpc', event => seen.push(['core', event.data]));
	const socket = await peer();
	const client = await import('../src/client.js');
	client.on('__rpc').subscribe(event => { if (event) seen.push(['on', event.data]); });
	client.on('room').subscribe(event => { if (event) seen.push(['room', event.data]); });
	expect(client.connect()).toBe(connection);
	await expect.poll(() => socket.frames.at(-1)).toEqual({ type: 'subscribe', topic: 'room', ref: 1 });
	send(socket, rpc('1', 1));
	send(socket, { type: 'batch', events: [rpc('2', 2), { topic: 'room', event: 'm', data: 3 }] });
	await expect.poll(() => seen).toEqual([['core', 1], ['on', 1], ['core', 2], ['on', 2], ['room', 3]]);
	expect(peers).toHaveLength(1);
});

it('lets a handler replace or remove listeners while an event is delivered', async () => {
	const seen = [];
	core.getCoreConnection();
	const again = event => {
		seen.push(['once', event.data]);
		stop(); other();
		core.onReservedEvent('__rpc', next => seen.push(['next', next.data]));
	};
	const stop = core.onReservedEvent('__rpc', again);
	const other = core.onReservedEvent('__rpc', event => seen.push(['other', event.data]));
	const socket = await peer();
	send(socket, rpc('1', 1));
	send(socket, rpc('2', 2));
	await expect.poll(() => seen).toEqual([['once', 1], ['next', 2]]);
	expect(() => core.onReservedEvent('room', () => {})).toThrow(TypeError);
});
