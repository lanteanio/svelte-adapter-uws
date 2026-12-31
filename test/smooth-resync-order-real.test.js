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
	let socket;
	let unsubscribe;
	let visibilityHandlers;
	let requests;
	let useCells;
	let rpcReply;

	beforeEach(async () => {
		vi.resetModules();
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
				reader = this;
			}
		});
		client = await import('../src/client.js');
		server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
		await new Promise((resolve) => server.once('listening', resolve));
		vi.stubGlobal('window', { location: { protocol: 'http:', host: '127.0.0.1:' + server.address().port } });
		server.on('connection', (ws) => {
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

	function replyFrame(reqId, states) {
		const reply = { topic: 'roster', you: 'me', cells: useCells, ack: 0, t: Date.now(), states };
		return rpcReply
			? { topic: '__rpc', event: 'reply', data: { reqId, data: reply } }
			: { topic: 'sync-reply:roster', event: 'reply', data: { reqId, reply } };
	}

	function sendReply(reqId, states) {
		return sendJson(replyFrame(reqId, states));
	}

	function sendFrame(event, key, data) {
		return sendJson({ topic: '__smooth:roster', event, data: { key, ...(data === undefined ? {} : { data }) }, t: Date.now() });
	}

	function visibility(hidden) {
		globalThis.document.hidden = hidden;
		globalThis.document.visibilityState = hidden ? 'hidden' : 'visible';
		for (const handler of visibilityHandlers.slice()) handler();
	}

	function states() {
		const out = {};
		channel.sample((key, _x, _y, state) => { out[key] = state.x; });
		return out;
	}

	const entry = (key, x) => ({ key, state: { x, y: 0 } });
	for (const mode of ['fresh', 'soft']) for (const transportStyle of ['direct', 'async', 'copy', 'rpc']) {
		for (const scenario of [
			'before', 'depart', 'newerOwn', 'disconnect', 'batch', 'public', 'empty', 'bare',
			'emptyOverlap', 'emptyOverlapStatus', 'cellPaused', 'cellUnpaused', 'cellPrior', 'cellOrder',
			...(mode === 'fresh' ? ['destroyReplay'] : ['destroyDecode', 'restartDecode'])
		]) {
			it(`${mode} ${transportStyle} ${scenario}`, async () => {
				useCells = Number(scenario.startsWith('cell'));
				rpcReply = transportStyle === 'rpc';
				connection = client.connect({ url: 'ws://127.0.0.1:' + server.address().port, maxReconnectAttempts: 0 });
				await client.ready();
				let nextReqId = 0;
				let received;
				const pending = new Map();
				unsubscribe = client.on(rpcReply ? '__rpc' : 'sync-reply:roster').subscribe((event) => {
					const value = event?.data;
					const resolve = pending.get(value?.reqId);
					if (resolve) {
						pending.delete(value.reqId);
						received = rpcReply ? value.data : value.reply;
						resolve(received);
					}
				});
				let releaseReplay;
				if (scenario === 'destroyReplay') {
					// Keep the topic's first update for the synchronous subscription replay.
					let first;
					releaseReplay = client.on('__smooth:roster').subscribe((event) => { first = event; });
					if (rpcReply) sendJson({ topic: '__smooth:roster', event: 'update-batch', data: { updates: [
						{ key: 'pre', data: { x: 123, y: 0 } }, { key: 'other', data: { x: 45, y: 0 } }
					] } });
					else sendFrame('update', 'pre', { x: 123, y: 0 });
					await waitFor(() => first);
				}
				const decoded = [];
				const { createSmoothChannel } = await import('../src/plugins/smooth/client.js');
				channel = createSmoothChannel({
					mode: 'pull', initial: { x: 0, y: 0 },
					apply: (state, command) => ({ x: state.x + command.dx, y: state.y }),
					transport: {
						sendCommand: (batch) => connection.send({ kind: 'commands', batch }),
						sync: () => {
							const request = new Promise((resolve) => {
								const reqId = ++nextReqId;
								pending.set(reqId, resolve);
								connection.send({ kind: 'sync', reqId });
							});
							if (transportStyle === 'async') return (async () => await request)();
							if (transportStyle === 'copy' || transportStyle === 'rpc') return (async () => {
								const basis = await request;
								return basis.states ? { ...basis, states: [...basis.states] } : { ...basis };
							})();
							return request;
						}
					},
					wire: { state: { pack: (value) => value, unpack: (value) => {
						decoded.push(value.x);
						if (value.x === 123 && (scenario === 'restartDecode' || scenario.startsWith('destroy'))) {
							if (scenario === 'restartDecode') channel.resync();
							else channel.destroy();
							if (transportStyle === 'async' || rpcReply) return value;
						}
						if (value.x === 123) throw new Error('invalid packed state');
						return value;
					} } }
				});
				await waitFor(() => requests.length === 1);
				if (releaseReplay) {
					sendReply(requests[0], [entry('me', 42), entry('bob', 1)]);
					await waitFor(() => decoded.includes(123));
					releaseReplay();
					let arrived;
					const off = client.on('witness').subscribe((event) => { arrived = event; });
					sendFrame('update', 'guest', { x: 77, y: 0 });
					sendJson({ topic: 'witness', event: 'end', data: {} });
					await waitFor(() => arrived);
					off();
					// Releasing the last subscriber must also release the cached guest.
					let replay;
					client.on('__smooth:roster').subscribe((event) => { replay = event; })();
					expect(replay).toBeNull();
					expect(decoded).toEqual([123]);
					expect(channel.predicted.x).toBe(0);
					expect(channel.stats().remoteCount).toBe(0);
					return;
				}
				sendReply(requests[0], [entry('me', 0), entry('bob', 1), entry('departing', 2)]);
				await waitFor(() => channel.self === 'me' && keys().length === 2);
				expect(keys()).toEqual(['bob', 'departing']);

				function place(key, x) {
					return sendJson({ topic: '__smoothcell:roster#1,0', event: 'update', data: { key, data: { x, y: 0 } }, t: Date.now() });
				}
				if (scenario === 'cellOrder') {
					place('departing', 4);
					await waitFor(() => states().departing === 4);
				}
				const paused = scenario === 'cellPaused' || scenario === 'cellPrior' || scenario === 'cellOrder';
				if (paused) reader._socket.pause();
				const overlap = scenario.startsWith('emptyOverlap');
				if (overlap) {
					visibility(true); visibility(false);
					await waitFor(() => requests.length === 2);
				}
				if (mode === 'fresh') channel.resync();
				else { visibility(true); visibility(false); }
				await waitFor(() => requests.length === (overlap ? 3 : 2));
				if (scenario === 'restartDecode' || scenario === 'destroyDecode') {
					sendReply(requests[1], [entry('bob', 123), entry('other', 45)]);
					await waitFor(() => decoded.includes(123));
					if (scenario === 'destroyDecode') {
						expect(channel.stats().remoteCount).toBe(0);
						expect(decoded).toEqual([0, 1, 2, 123]);
						return;
					}
					await waitFor(() => requests.length === 3);
					sendJson({ type: 'batch', events: [
						{ topic: '__smooth:roster', event: 'update', data: { key: 'early', data: { x: 3, y: 0 } }, t: Date.now() },
						replyFrame(requests[2], [entry('bob', 88)]),
						{ topic: '__smooth:roster', event: 'update', data: { key: 'guest', data: { x: 77, y: 0 } }, t: Date.now() }
					] });
					await waitFor(() => pending.size === 0 && decoded.includes(88));
					expect(states()).toEqual({ bob: 88, guest: 77 });
					expect(decoded).toEqual([0, 1, 2, 123, 3, 77, 88]);
				} else if (scenario === 'public') {
					const payloads = [{ states: ['pending', 'active'], id: 2 }, { states: ['closed'], id: 3 }];
					const events = [];
					const off = client.on('example-app').subscribe((event) => {
						if (event?.data) events.push(event.data);
					});
					try {
						for (const data of payloads) sendJson({ topic: 'example-app', event: 'status', data });
						const frame = replyFrame(requests[1], [entry('me', 88)]);
						sendJson(frame);
						await waitFor(() => decoded.includes(88));
						expect(events).toHaveLength(2);
						const sent = rpcReply ? frame.data.data : frame.data.reply;
						for (const [value, original] of [[events[0], payloads[0]], [events[1], payloads[1]],
							[received, sent], [received.states, sent.states], [received.states[0], sent.states[0]]]) {
							expect(Reflect.ownKeys(value)).toEqual(Reflect.ownKeys(original));
						}
						expect(events).toStrictEqual(payloads);
						expect(Object.assign(events[0], events[1])).toStrictEqual(payloads[1]);
					} finally { off(); }
				} else if (overlap) {
					// Both promises settle after this batch. The older request answers
					// last, after another peer joined the new, initially empty roster.
					const current = replyFrame(requests[2], []);
					const older = replyFrame(requests[1], []);
					const header = rpcReply ? current.data.data : current.data.reply;
					(rpcReply ? older.data.data : older.data.reply).t = header.t - 15;
					const events = [
						{ topic: '__smooth:roster', event: 'update', data: { key: 'early', data: { x: 3, y: 0 } }, t: header.t },
						current,
						{ topic: '__smooth:roster', event: 'update', data: { key: 'guest', data: { x: 77, y: 0 } }, t: header.t }
					];
					if (scenario === 'emptyOverlapStatus') events.push({ topic: 'example-app', event: 'status', data: header });
					events.push(older);
					sendJson({ type: 'batch', events });
					await waitFor(() => pending.size === 0);
					expect(states()).toEqual({ guest: 77 });
					expect(decoded).toEqual([0, 1, 2, 3, 77]);
				} else if (scenario === 'empty' || scenario === 'bare') {
					const frame = replyFrame(requests[1], []);
					const header = rpcReply ? frame.data.data : frame.data.reply;
					if (scenario === 'bare') {
						delete header.states;
						delete header.you;
					}
					const seen = [];
					const off = client.on('example-app').subscribe((event) => {
						if (event?.data) seen.push(event.data);
					});
					try {
						sendJson({ type: 'batch', events: [
							{ topic: 'example-app', event: 'reply', data: { ...header, t: header.t - 1 } },
							{ topic: '__smooth:roster', event: 'update', data: { key: 'early', data: { x: 3, y: 0 } }, t: Date.now() },
							frame,
							{ topic: '__smooth:roster', event: 'update', data: { key: 'guest', data: { x: 77, y: 0 } }, t: Date.now() },
							{ topic: 'example-app', event: 'status', data: { ...header, states: undefined } },
							{ topic: 'example-app', event: 'status', data: header },
							{ topic: 'example-app', event: 'status', data: { reply: header } },
							{ topic: 'example-app', event: 'reply', data: header },
							{ topic: 'example-app', event: 'reply', data: { ...header, t: header.t + 1 } },
							{ topic: '__rpc', event: 'result', data: { reqId: 99, data: { topic: 'roster', you: 'other' } } }
						] });
						await waitFor(() => pending.size === 0 && seen.length === 6);
						expect(states()).toEqual({ guest: 77 });
						expect(decoded).toEqual([0, 1, 2, 3, 77]);
					} finally { off(); }
				} else if (scenario === 'batch') {
					sendJson({ type: 'batch', events: [
						{ topic: '__smooth:roster', event: 'update', data: { key: 'bob', data: { x: 3, y: 0 } }, t: Date.now() },
						replyFrame(requests[1], [entry('me', 0), entry('bob', 88)]),
						{ topic: '__smooth:roster', event: 'update', data: { key: 'guest', data: { x: 77, y: 0 } }, t: Date.now() }
					] });
					await waitFor(() => pending.size === 0 && decoded.includes(88) && decoded.includes(77));
					expect(states()).toEqual({ bob: 88, guest: 77 });
				} else if (scenario === 'before' || scenario === 'newerOwn' || scenario === 'disconnect') {
					const own = scenario === 'newerOwn';
					sendFrame('update', own ? 'me' : 'bob', { x: 3, y: 0 });
					await waitFor(() => own ? channel.predicted.x === 3 : states().bob === 3);
					if (scenario === 'disconnect') {
						socket.terminate();
						await waitFor(() => reader.readyState === WebSocket.CLOSED);
						expect(states().bob).toBe(3);
						return;
					}
					await pause(15);
					sendReply(requests[1], [entry('me', own ? 88 : 0), entry('bob', own ? 3 : 88)]);
					await waitFor(() => pending.size === 0 && decoded.includes(88));
					await pause(50);
					expect(own ? channel.predicted.x : states().bob).toBe(88);
				} else if (scenario === 'depart') {
					sendFrame('remove', 'departing');
					await waitFor(() => !keys().includes('departing'));
					await pause(15);
					sendReply(requests[1], [entry('me', 0), entry('bob', 1), entry('departing', 88)]);
					await waitFor(() => pending.size === 0 && decoded.includes(88));
					await pause(50);
					expect(states().departing).toBe(88);
				} else if (scenario === 'cellOrder') {
					const peers = ['departing', 'early', 'late', 'base', 'moved', 'bad'];
					let buffered = reader._socket.readableLength;
					buffered += place('early', 5);
					buffered += place('base', 6);
					buffered += sendReply(requests[1], [entry('me', 0), ...peers.map((key, i) => entry(key, 88 + i))]);
					buffered += place('late', 7);
					buffered += place('moved', 8);
					buffered += place('bad', 123);
					buffered += sendFrame('update', 'base', { x: 9, y: 0 });
					buffered += sendFrame('update', 'moved', { x: 10, y: 0 });
					buffered += sendJson({ topic: '__smoothcell:roster#0,0', event: 'cell-batch', data: {
						t: Date.now(), entries: [...peers.map((key) => ({ key, remove: true })), { key: 'witness', data: { x: 77, y: 0 } }]
					} });
					await waitFor(() => reader._socket.readableLength >= buffered);
					reader._socket.resume();
					await waitFor(() => decoded.includes(88) && decoded.includes(77));
					// Only a valid placement after the roster can defeat a removal from another cell.
					expect(states()).toEqual({ late: 7, moved: 10, witness: 77 });
					expect(decoded.sort((a, b) => a - b)).toEqual([0, 0, 1, 2, 4, 5, 6, 7, 8, 9, 10, 77, 88, 89, 90, 91, 92, 93, 123]);
				} else {
					let buffered = reader._socket.readableLength;
					const victim = scenario === 'cellPrior' ? 'departing' : 'guest';
					buffered += sendReply(requests[1], [entry('me', 0), entry('bob', 1), entry(victim, 88)]);
					if (paused) await waitFor(() => reader._socket.readableLength >= buffered);
					else await waitFor(() => states()[victim] === 88);
					buffered += sendJson({ topic: '__smoothcell:roster#0,0', event: 'cell-batch', data: {
						t: Date.now(), entries: [{ key: victim, remove: true }, { key: 'witness', data: { x: 77, y: 0 } }]
					} });
					if (paused) {
						await waitFor(() => reader._socket.readableLength >= buffered);
						reader._socket.resume();
					}
					await waitFor(() => pending.size === 0 && decoded.includes(88) && decoded.includes(77));
					await pause(50);
					expect(states()[victim]).toBeUndefined();
					expect(states().witness).toBe(77);
				}
			}, 15_000);
		}
	}
});

it('keeps unresolved empty headers across other syncs without keeping a history of all replies', async () => {
	const connection = await import('../src/client-connection.js');
	const { watchFrameReceipts, syncReplyReceipt } = connection;
	const topic = 'shared';
	function receive(t) {
		const reply = { topic, t, ack: 0, states: [] };
		connection.recordFrameReceipt({ topic: '__rpc', event: 'reply', data: { data: reply } });
		return { copy: { ...reply, states: [] }, at: connection.frameReceipt };
	}

	const stop = watchFrameReceipts(topic);
	try {
		const slow = receive(0);
		for (let i = 1; i <= 100; i++) {
			const done = watchFrameReceipts(topic, 2);
			const active = receive(i);
			const older = receive(-i);
			expect(syncReplyReceipt(older.copy)).toBe(older.at);
			expect(syncReplyReceipt(active.copy)).toBe(active.at);
			done();
		}
		const extra = Array.from({ length: 1000 }, (_, i) => receive(1000 + i));
		expect(syncReplyReceipt(slow.copy)).toBe(slow.at);
		// Peak overlap was three. Keep the slow reply, two more possible
		// answers from that window and the latest candidate.
		const retained = extra.filter(({ copy }) => syncReplyReceipt(copy) !== undefined);
		expect(retained.map(({ copy }) => copy.t)).toEqual([1000, 1001, 1999]);
	} finally {
		stop();
	}
	expect(connection.recordFrameReceipt).toBeUndefined();
});

it('keeps a shared reply after one channel resumes, and an unresolved reply when another channel stops', async () => {
	const connection = await import('../src/client-connection.js');
	const { watchFrameReceipts, syncReplyReceipt } = connection;
	const topic = 'shared';
	function receive(t) {
		connection.recordFrameReceipt({ topic: '__rpc', event: 'reply', data: { data: { topic, t, states: [] } } });
		return connection.frameReceipt;
	}
	const stop = watchFrameReceipts(topic);
	let done = watchFrameReceipts(topic);
	try {
		const shared = receive(5);
		expect(syncReplyReceipt({ topic, t: 5, states: [] })).toBe(shared);
		done();
		done = watchFrameReceipts(topic);
		receive(6);
		expect(syncReplyReceipt({ topic, t: 5, states: [] })).toBe(shared);
	} finally {
		stop();
		done();
	}

	const first = watchFrameReceipts(topic);
	const second = watchFrameReceipts(topic);
	try {
		const a = receive(10);
		const b = receive(11);
		expect(syncReplyReceipt({ topic, t: 10, states: [] })).toBe(a);
		first();
		receive(12);
		expect(syncReplyReceipt({ topic, t: 11, states: [] })).toBe(b);
	} finally {
		first();
		second();
	}

	let a = watchFrameReceipts(topic);
	let b = watchFrameReceipts(topic);
	try {
		for (const t of [20, 21, 22]) {
			const stamp = receive(t);
			expect(syncReplyReceipt({ topic, t, states: [] })).toBe(stamp);
			a();
			a = b;
			b = watchFrameReceipts(topic);
		}
		const delayed = connection.frameReceipt;
		receive(23);
		expect(syncReplyReceipt({ topic, t: 22, states: [] })).toBe(delayed);
	} finally {
		a();
		b();
	}
});

it.each(['sync', 'reply'])('matches a copied custom %s between status events', async (event) => {
	const connection = await import('../src/client-connection.js');
	const reply = { topic: 'custom', t: 1010, ack: 0 };
	const stop = connection.watchFrameReceipts(reply.topic);
	try {
		connection.recordFrameReceipt({ topic: 'app', event: 'status', data: { ...reply, t: 1009 } });
		connection.recordFrameReceipt({ topic: 'app', event, data: reply });
		const at = connection.frameReceipt;
		connection.recordFrameReceipt({ topic: 'app', event: 'status', data: { ...reply } });
		connection.recordFrameReceipt({ topic: 'app', event: 'status', data: { ...reply, t: 1011 } });
		expect(connection.syncReplyReceipt(reply)).toBe(at);
		expect(connection.syncReplyReceipt({ ...reply })).toBe(at);
	} finally {
		stop();
	}
});

it.each(['shared', 'timed out'])('retains a delayed reply across a %s request and later syncs', async (scenario) => {
	const connection = await import('../src/client-connection.js');
	const { watchFrameReceipts, syncReplyReceipt } = connection;
	const topic = 'shared';
	function receive(t, consume = true) {
		connection.recordFrameReceipt({ topic: '__rpc', event: 'reply', data: { data: { topic, t, states: [] } } });
		const at = connection.frameReceipt;
		if (consume) expect(syncReplyReceipt({ topic, t, states: [] })).toBe(at);
		return at;
	}
	const independent = watchFrameReceipts(topic);
	const delayed = watchFrameReceipts(topic);
	const shared = scenario === 'shared';
	let fast = shared ? watchFrameReceipts(topic) : null;
	try {
		if (!shared) independent(); // the transport timed out before the reply
		receive(1, shared);
		if (shared) independent();
		const expected = receive(2, shared);
		fast?.();
		for (let i = 3; i <= 100; i++) {
			fast = watchFrameReceipts(topic);
			receive(i);
			fast();
		}
		expect(syncReplyReceipt({ topic, t: 2, states: [] })).toBe(expected);
	} finally {
		independent();
		fast?.();
		delayed();
	}
});
