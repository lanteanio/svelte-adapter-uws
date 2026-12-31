import { once } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import WebSocket, { WebSocketServer } from 'ws';

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(check) {
	const deadline = Date.now() + 4000;
	while (!check()) {
		if (Date.now() >= deadline) throw new Error('timed out waiting for smooth socket state');
		await pause(2);
	}
}

describe('smooth roster ordering on a live socket', () => {
	let client;
	let channel;
	let connection;
	let server;
	let reader;
	let url;
	let socket;
	let unsubscribe;
	let visibilityHandlers;
	let requests;

	beforeEach(async () => {
		vi.resetModules();
		reader = undefined;
		visibilityHandlers = [];
		requests = [];
		vi.stubGlobal('document', {
			hidden: false,
			visibilityState: 'visible',
			addEventListener(type, handler) {
				if (type === 'visibilitychange') visibilityHandlers.push(handler);
			},
			removeEventListener(type, handler) {
				if (type === 'visibilitychange') visibilityHandlers = visibilityHandlers.filter((entry) => entry !== handler);
			}
		});
		vi.stubGlobal('WebSocket', class extends WebSocket {
			constructor(...args) {
				super(...args);
				if (this.url === url) reader = this;
			}
		});
		client = await import('../src/client.js');
		server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
		await new Promise((resolve) => server.once('listening', resolve));
		vi.stubGlobal('window', { location: { protocol: 'http:', host: '127.0.0.1:' + server.address().port } });
		url = 'ws://127.0.0.1:' + server.address().port + '/';
		server.on('connection', (ws, request) => {
			if (request.url !== '/') return;
			socket = ws;
			ws.send(JSON.stringify({ type: 'welcome', wireRevision: 1, sessionId: 'live-roster' }));
			ws.on('message', (raw) => {
				const message = JSON.parse(raw.toString());
				if (message.kind === 'sync') requests.push(message.reqId);
			});
		});
	});

	afterEach(async () => {
		channel?.destroy();
		unsubscribe?.();
		connection?.close();
		for (const ws of server.clients) ws.terminate();
		await new Promise((resolve) => server.close(resolve));
		vi.unstubAllGlobals();
	});

	function keys() {
		const result = [];
		channel.sample((key) => result.push(key));
		return result.sort();
	}

	function sendJson(frame) {
		const text = JSON.stringify(frame);
		const size = Buffer.byteLength(text);
		socket.send(text);
		return size + (size < 126 ? 2 : 4);
	}

	function sendReply(reqId, states) {
		return sendJson({
			topic: 'sync-reply:roster', event: 'reply',
			data: { reqId, reply: { topic: 'roster', you: 'me', ack: 0, t: Date.now(), states } }
		});
	}

	function sendFrame(event, key, data) {
		return sendJson({ topic: '__smooth:roster', event, data: { key, ...(data === undefined ? {} : { data }) }, t: Date.now() });
	}

	function visibility(hidden) {
		globalThis.document.hidden = hidden;
		globalThis.document.visibilityState = hidden ? 'hidden' : 'visible';
		for (const handler of visibilityHandlers.slice()) handler();
	}

	it('keeps the paused roster reader when another socket opens', async () => {
		connection = client.connect({ url, maxReconnectAttempts: 0 });
		await client.ready();
		const roster = reader;
		roster._socket.pause();
		const other = new globalThis.WebSocket(url + 'other');
		try {
			await once(other, 'open');
			expect(reader).toBe(roster);
			const buffered = roster._socket.readableLength;
			const size = sendFrame('update', 'bob', { x: 7, y: 0 });
			await waitFor(() => reader._socket.readableLength >= buffered + size);
			expect(other._socket.isPaused()).toBe(false);
		} finally {
			roster._socket.resume();
			other.terminate();
		}
	});

	it.each(['fresh', 'soft'])('preserves later updates and removals across a %s resync', async (mode) => {
		connection = client.connect({ url, maxReconnectAttempts: 0 });
		await client.ready();
		let nextReqId = 0;
		const pending = new Map();
		unsubscribe = client.on('sync-reply:roster').subscribe((event) => {
			const value = event?.data;
			const resolve = pending.get(value?.reqId);
			if (resolve) {
				pending.delete(value.reqId);
				resolve(value.reply);
			}
		});
		const decoded = [];
		const { createSmoothChannel } = await import('../src/plugins/smooth/client.js');
		channel = createSmoothChannel({
			mode: 'pull', initial: { x: 0, y: 0 },
			apply: (state, command) => ({ x: state.x + command.dx, y: state.y }),
			transport: {
				sendCommand: (batch) => connection.send({ kind: 'commands', batch }),
				sync: () => new Promise((resolve) => {
					const reqId = ++nextReqId;
					pending.set(reqId, resolve);
					connection.send({ kind: 'sync', reqId });
				})
			},
			wire: { state: { pack: (value) => value, unpack: (value) => {
				decoded.push(value.x);
				if (value.x === 123) throw new Error('invalid packed state');
				return value;
			} } }
		});
		await waitFor(() => requests.length === 1);
		sendReply(requests[0], [
			{ key: 'me', state: { x: 0, y: 0 } },
			{ key: 'bob', state: { x: 1, y: 0 } },
			{ key: 'departing', state: { x: 2, y: 0 } }
		]);
		await waitFor(() => channel.self === 'me' && keys().length === 2);
		expect(keys()).toEqual(['bob', 'departing']);

		reader._socket.pause();
		if (mode === 'fresh') channel.resync();
		else { visibility(true); visibility(false); }
		await waitFor(() => requests.length === 2);
		let buffered = reader._socket.readableLength;
		buffered += sendReply(requests[1], [
			{ key: 'me', state: { x: 0, y: 0 } },
			{ key: 'bob', state: { x: 1, y: 0 } },
			{ key: 'departing', state: { x: 2, y: 0 } }
		]);
		await waitFor(() => reader._socket.readableLength >= buffered);
		buffered += sendFrame('update', 'still', { x: 77, y: 0 });
		buffered += sendJson({ topic: '__smooth:roster', event: 'update-batch', data: { updates: [
			{ key: 'brief', data: { x: 88, y: 0 } },
			{ key: 'brief', remove: true },
			{ key: 'bob', data: { x: 9, y: 0 } },
			{ key: 'invalid', data: { x: 123, y: 0 } }
		] }, t: Date.now() });
		buffered += sendFrame('remove', 'departing');
		await waitFor(() => reader._socket.readableLength >= buffered);
		reader._socket.resume();
		await waitFor(() => pending.size === 0 && decoded.filter((x) => x === 1).length === 2 && decoded.includes(123));
		expect(decoded.filter((x) => x === 77)).toHaveLength(1);
		expect(decoded.filter((x) => x === 88)).toHaveLength(1);
		expect(decoded.filter((x) => x === 123)).toHaveLength(1);
		expect(keys()).toEqual(['bob', 'still']);
		const values = new Map();
		const positions = new Map();
		channel.sample((key, x, _y, state) => { values.set(key, state); positions.set(key, x); });
		expect(values.get('bob')).toEqual({ x: 9, y: 0 });
		expect(positions.get('still')).toBe(77);
	});

	it.each(['fresh', 'soft'])('uses the new self key when replaying updates buffered with a %s resync reply', async (mode) => {
		connection = client.connect({ url, maxReconnectAttempts: 0 });
		await client.ready();
		let nextReqId = 0;
		const pending = new Map();
		unsubscribe = client.on('sync-reply:roster').subscribe((event) => {
			const value = event?.data;
			const resolve = pending.get(value?.reqId);
			if (resolve) {
				pending.delete(value.reqId);
				resolve(value.reply);
			}
		});
		const { createSmoothChannel } = await import('../src/plugins/smooth/client.js');
		channel = createSmoothChannel({
			mode: 'pull', initial: { x: 0, y: 0 },
			apply: (state, command) => ({ x: state.x + command.dx, y: state.y }),
			transport: {
				sendCommand: (batch) => connection.send({ kind: 'commands', batch }),
				sync: () => new Promise((resolve) => {
					const reqId = ++nextReqId;
					pending.set(reqId, resolve);
					connection.send({ kind: 'sync', reqId });
				})
			}
		});
		await waitFor(() => requests.length === 1);
		sendReply(requests[0], [
			{ key: 'me', state: { x: 0, y: 0 } },
			{ key: 'bob', state: { x: 1, y: 0 } }
		]);
		await waitFor(() => channel.self === 'me' && keys().includes('bob'));
		reader._socket.pause();
		if (mode === 'fresh') channel.resync();
		else { visibility(true); visibility(false); }
		await waitFor(() => requests.length === 2);
		let buffered = reader._socket.readableLength;
		buffered += sendJson({ topic: 'sync-reply:roster', event: 'reply', data: {
			reqId: requests[1], reply: { topic: 'roster', you: 'new-me', ack: 0, t: Date.now(), states: [
				{ key: 'new-me', state: { x: 0, y: 0 } },
				{ key: 'bob', state: { x: 1, y: 0 } },
				{ key: 'me', state: { x: 2, y: 0 } }
			] }
		} });
		await waitFor(() => reader._socket.readableLength >= buffered);
		buffered += sendFrame('update', 'new-me', { x: 7, y: 0 });
		buffered += sendFrame('update', 'me', { x: 11, y: 0 });
		await waitFor(() => reader._socket.readableLength >= buffered);
		reader._socket.resume();
		await waitFor(() => channel.self === 'new-me' && pending.size === 0);
		expect(keys()).toEqual(['bob', 'me']);
		expect(channel.predicted).toEqual({ x: 7, y: 0 });
		const states = new Map();
		channel.sample((key, _x, _y, state) => states.set(key, state));
		expect(states.get('me')).toEqual({ x: 11, y: 0 });
	});
});
