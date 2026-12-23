import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { lateErrors } from './helpers/late-errors.js';
import { WebSocketServer } from 'ws';
import { encodeCell, CELL_SCHEMA_VERSION } from '../src/plugins/smooth/cell-codec.js';
import { buildBinaryFrame } from '../src/runtime/wire.js';

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(check, timeoutMs = 4000) {
	const deadline = Date.now() + timeoutMs;
	while (!check()) {
		if (Date.now() >= deadline) throw new Error('timed out waiting for smooth channel state');
		await pause(2);
	}
}

const applyMove = (state, cmd) => ({ x: state.x + (cmd.dx || 0), y: state.y + (cmd.dy || 0) });

describe('smooth observer clock isolation and interrupted fresh resyncs over live sockets', () => {
	let client;
	let runtime;
	let createSmoothChannel;
	let server;
	let connection;
	let peers;
	let mono;
	let rafs;
	let nextRaf;
	let visHandlers;
	let channels;
	let disposers;

	beforeEach(async () => {
		vi.resetModules();
		mono = 10_000;
		rafs = new Map();
		nextRaf = 0;
		visHandlers = [];
		peers = [];
		channels = [];
		disposers = [];

		vi.stubGlobal('requestAnimationFrame', (cb) => {
			const id = ++nextRaf;
			rafs.set(id, cb);
			return id;
		});
		vi.stubGlobal('cancelAnimationFrame', (id) => rafs.delete(id));
		vi.stubGlobal('document', {
			hidden: false,
			visibilityState: 'visible',
			addEventListener(type, fn) {
				if (type === 'visibilitychange') visHandlers.push(fn);
			},
			removeEventListener(type, fn) {
				visHandlers = visHandlers.filter((h) => h !== fn);
			}
		});

		runtime = await import('../src/client-runtime.js');
		runtime.setRuntimeEnv({
			clock: {
				now: () => 50_000 + (mono - 10_000),
				monotonic: () => mono,
				wallEpoch: () => 50_000 + (mono - 10_000)
			}
		});
		client = await import('../src/client.js');
		({ createSmoothChannel } = await import('../src/plugins/smooth/client.js'));

		server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
		await new Promise((resolve) => server.once('listening', resolve));
		vi.stubGlobal('window', { location: { protocol: 'http:', host: '127.0.0.1:' + server.address().port } });
	});

	afterEach(async () => {
		for (const dispose of disposers) dispose();
		for (const ch of channels) ch.destroy();
		connection?.close();
		runtime?.resetRuntimeEnv();
		for (const socket of server.clients) socket.terminate();
		await new Promise((resolve) => server.close(resolve));
		vi.unstubAllGlobals();
	});

	function fireVisibility(hidden) {
		globalThis.document.hidden = hidden;
		globalThis.document.visibilityState = hidden ? 'hidden' : 'visible';
		for (const handler of visHandlers.slice()) handler();
	}

	function stepAllFrames() {
		const callbacks = [...rafs.values()];
		rafs.clear();
		for (const cb of callbacks) cb(mono);
	}

	function setupEchoServer(onSync) {
		server.on('connection', (socket) => {
			peers.push(socket);
			socket.send(JSON.stringify({ type: 'welcome', wireRevision: 1, sessionId: 'session-' + peers.length }));
			socket.on('message', (raw) => {
				const msg = JSON.parse(raw.toString());
				if (msg.kind === 'sync') onSync(socket, msg);
			});
		});
	}

	function watchWireTopic(topicName) {
		let count = 0;
		const stop = client.on('__smooth:' + topicName).subscribe((ev) => {
			if (ev) count++;
		});
		disposers.push(stop);
		return () => count;
	}

	function makeSocketTransport(topicName, extra = {}) {
		let nextReqId = 1;
		const pending = new Map();
		const receivedReqIds = new Set();
		const stop = client.on('sync-reply:' + topicName).subscribe((ev) => {
			if (!ev || !ev.data) return;
			receivedReqIds.add(ev.data.reqId);
			const resolve = pending.get(ev.data.reqId);
			if (resolve) {
				pending.delete(ev.data.reqId);
				resolve(ev.data.reply);
			}
		});
		disposers.push(stop);
		return {
			receivedReqIds,
			sendCommand: (batch) => connection.send({ kind: 'commands', topic: topicName, batch }),
			sendShoot: (payload) => {
				extra.shots?.push(payload);
			},
			sync: () => new Promise((resolve) => {
				const reqId = nextReqId++;
				pending.set(reqId, resolve);
				connection.send({ kind: 'sync', topic: topicName, reqId });
			})
		};
	}

	function sendSyncReply(entry, reply) {
		entry.socket.send(JSON.stringify({
			topic: 'sync-reply:' + entry.msg.topic,
			event: 'reply',
			data: { reqId: entry.msg.reqId, reply }
		}));
	}

	describe('passive observer clock side-effect freedom', () => {
		it('keeps first paint, active post-paint slew, and post-resync paint bit-for-bit identical with vs without observers', async () => {
			const pendingSyncs = [];
			setupEchoServer((socket, msg) => {
				pendingSyncs.push({ socket, msg });
			});

			connection = client.connect({ url: 'ws://127.0.0.1:' + server.address().port, maxReconnectAttempts: 0 });
			await client.ready();

			const plainShots = [];
			const obsShots = [];
			const tPlain = makeSocketTransport('obs-plain', { shots: plainShots });
			const tObs = makeSocketTransport('obs-watched', { shots: obsShots });
			const plainUpdates = watchWireTopic('obs-plain');
			const obsUpdates = watchWireTopic('obs-watched');

			// Sync starts at mono = 9_800 and arrives at mono = 10_000 with t = 50_000:
			// lower = 40_000, upper = 40_200 (200ms RTT window).
			mono = 9_800;
			const plain = createSmoothChannel({
				apply: applyMove,
				initial: { x: 0, y: 0 },
				transport: tPlain,
				interpolationMs: 50,
				extrapolateMs: 200,
				snapGapMs: 500,
				resumeEaseMs: 0
			});
			const observed = createSmoothChannel({
				apply: applyMove,
				initial: { x: 0, y: 0 },
				transport: tObs,
				interpolationMs: 50,
				extrapolateMs: 200,
				snapGapMs: 500,
				resumeEaseMs: 0
			});
			channels.push(plain, observed);

			await waitFor(() => pendingSyncs.length === 2);

			mono = 10_000;
			for (const entry of pendingSyncs) {
				sendSyncReply(entry, {
					topic: entry.msg.topic,
					t: 50_000,
					you: 'me',
					ack: 0,
					lc: 1,
					states: [
						{ key: 'me', state: { x: 0, y: 0 } },
						{ key: 'other', state: { x: 0, y: 0 } }
					]
				});
			}
			await waitFor(() => plain.self === 'me' && observed.self === 'me');

			const plainFrames = [];
			const obsFrames = [];
			plain.onFrame((local, remote) => {
				plainFrames.push({ x: remote.get('other').x, localX: local.x, offset: plain.clockOffset });
			});
			observed.onFrame((local, remote) => {
				obsFrames.push({ x: remote.get('other').x, localX: local.x, offset: observed.clockOffset });
			});

			// First paint is queued, not executed yet. Run every passive observer
			// on the watched channel ONLY (plain stays completely unobserved).
			const preView = observed.sample((_k, _x, _y) => {});
			expect(preView.renderTime).toBe(49_950);
			observed.forEachRemote(() => {});
			expect(observed.stats().clockSynced).toBe(true);
			expect(observed.stats(10_500).clockSynced).toBe(true);
			observed.shoot({ fire: true });
			expect(obsShots).toHaveLength(1);
			// Passive reads must not initialize the clock offset before first paint.
			expect(observed.clockOffset).toBe(null);
			expect(plain.clockOffset).toBe(null);

			// Deliver a 100ms newer server stamp (cand = 40_100 <= upper = 40_200)
			// before the queued first paint runs.
			mono = 10_010;
			const peer = peers[0];
			const beforeStamped = plainUpdates();
			const beforeObsStamped = obsUpdates();
			for (const topic of ['obs-plain', 'obs-watched']) {
				peer.send(JSON.stringify({
					topic: '__smooth:' + topic,
					event: 'update',
					data: { key: 'other', data: { x: 110, y: 0 } },
					t: 50_110
				}));
			}
			await waitFor(() => plainUpdates() > beforeStamped && obsUpdates() > beforeObsStamped);
			expect(observed.clockOffset).toBe(null);
			expect(plain.clockOffset).toBe(null);

			// First paint at mono = 10_050: clean target is 40_100 -> renderTime = 50_100 -> x = 100.
			// If a pre-paint observer mutated clock state at mono = 10_000, the
			// offset would have slewed from 40_000 by only 50 * 0.05 = 2.5ms instead!
			mono = 10_050;
			stepAllFrames();

			expect(plainFrames).toHaveLength(1);
			expect(obsFrames).toHaveLength(1);
			expect(plainFrames[0].offset).toBe(40_100);
			expect(plainFrames[0].x).toBeCloseTo(100, 6);
			expect(Object.is(obsFrames[0].x, plainFrames[0].x)).toBe(true);
			expect(Object.is(obsFrames[0].localX, plainFrames[0].localX)).toBe(true);
			expect(Object.is(obsFrames[0].offset, plainFrames[0].offset)).toBe(true);

			// Now raise target to 40_150 (within upper = 40_200) so diff = +50ms > 0
			// and the clock is actively slewing across subsequent frames.
			mono = 10_060;
			const beforeSlewP = plainUpdates();
			const beforeSlewO = obsUpdates();
			for (const topic of ['obs-plain', 'obs-watched']) {
				peer.send(JSON.stringify({
					topic: '__smooth:' + topic,
					event: 'update',
					data: { key: 'other', data: { x: 210, y: 0 } },
					t: 50_210
				}));
			}
			await waitFor(() => plainUpdates() > beforeSlewP && obsUpdates() > beforeSlewO);

			// Run 10 actively-slewing post-paint frames with aggressive observer reads
			// (including far-future mono arguments) between every frame.
			for (let i = 1; i <= 10; i++) {
				mono += 16;
				observed.sample((_k, _x, _y) => {}, mono + 50_000);
				observed.forEachRemote(() => {});
				observed.stats(mono + 50_000);
				observed.shoot({ fire: true });
				stepAllFrames();
			}

			// Confirm the clock actually slewed over those 10 frames (diff > 0 was exercised).
			expect(plainFrames.at(-1).offset).toBeGreaterThan(40_100);
			expect(plainFrames.at(-1).offset).toBeLessThan(40_150);
			expect(obsFrames.length).toBe(plainFrames.length);
			for (let i = 0; i < plainFrames.length; i++) {
				expect(Object.is(obsFrames[i].x, plainFrames[i].x)).toBe(true);
				expect(Object.is(obsFrames[i].localX, plainFrames[i].localX)).toBe(true);
				expect(Object.is(obsFrames[i].offset, plainFrames[i].offset)).toBe(true);
			}

			// Fresh resync resets renderedRevision = -1 and clock state; pre-paint
			// observation before the first post-resync paint must also be side-effect-free.
			mono = 10_300;
			plain.resync();
			observed.resync();
			await waitFor(() => pendingSyncs.length === 4);

			mono = 10_400;
			for (const entry of pendingSyncs.slice(2)) {
				sendSyncReply(entry, {
					topic: entry.msg.topic,
					t: 60_000,
					you: 'me',
					ack: 0,
					lc: 1,
					states: [
						{ key: 'me', state: { x: 0, y: 0 } },
						{ key: 'other', state: { x: 0, y: 0 } }
					]
				});
			}
			await waitFor(() => plain.clockOffset === null && observed.clockOffset === null);

			observed.sample((_k, _x, _y) => {});
			observed.forEachRemote(() => {});
			expect(observed.stats(mono + 1000).clockSynced).toBe(true);
			expect(observed.clockOffset).toBe(null);

			// 100ms newer stamp after resync (cand = 49_700 <= upper = 49_700).
			mono = 10_410;
			const beforePostP = plainUpdates();
			const beforePostO = obsUpdates();
			for (const topic of ['obs-plain', 'obs-watched']) {
				peer.send(JSON.stringify({
					topic: '__smooth:' + topic,
					event: 'update',
					data: { key: 'other', data: { x: 110, y: 0 } },
					t: 60_110
				}));
			}
			await waitFor(() => plainUpdates() > beforePostP && obsUpdates() > beforePostO);

			mono = 10_450;
			stepAllFrames();
			expect(plainFrames.at(-1).offset).toBe(49_700);
			expect(Object.is(obsFrames.at(-1).x, plainFrames.at(-1).x)).toBe(true);
			expect(Object.is(obsFrames.at(-1).offset, plainFrames.at(-1).offset)).toBe(true);
		});

		it('does not commit clock offset on unstamped updates or short-timestamp cell frames before first paint', async () => {
			const pendingSyncs = [];
			setupEchoServer((socket, msg) => {
				pendingSyncs.push({ socket, msg });
			});

			connection = client.connect({ url: 'ws://127.0.0.1:' + server.address().port, maxReconnectAttempts: 0 });
			await client.ready();

			const transport = makeSocketTransport('cell-peek');
			const wireUpdates = watchWireTopic('cell-peek');
			mono = 9_900;
			const ch = createSmoothChannel({
				apply: applyMove,
				initial: { x: 0, y: 0 },
				transport,
				interpolationMs: 50
			});
			channels.push(ch);

			await waitFor(() => pendingSyncs.length === 1);
			mono = 10_000;
			sendSyncReply(pendingSyncs[0], {
				topic: 'cell-peek',
				cells: 1,
				t: 50_000,
				you: 'me',
				ack: 0,
				states: [
					{ key: 'me', state: { x: 0, y: 0 } },
					{ key: 'other', state: { x: 0, y: 0 } }
				]
			});
			await waitFor(() => ch.self === 'me');

			const frames = [];
			ch.onFrame((_local, remote) => {
				frames.push({ x: remote.get('other').x, offset: ch.clockOffset });
			});

			// Send an unstamped update (exercises interpolate.js stampOf peek).
			const before = wireUpdates();
			peers[0].send(JSON.stringify({
				topic: '__smooth:cell-peek',
				event: 'update',
				data: { key: 'other', data: { x: 5, y: 0 } }
			}));
			await waitFor(() => wireUpdates() > before);
			expect(ch.clockOffset).toBe(null);

			// Send a short-timestamp binary cell frame (exercises client.js getRefEpochMs peek)
			// carrying a 100ms newer timestamp (50_110 at mono = 10_010 -> cand = 40_100).
			mono = 10_010;
			peers[0].send(JSON.stringify({ type: 'wire-id', topic: '__smoothcell:cell-peek#0,0', id: 42 }));
			const payload = encodeCell('update', { key: 'other', data: { x: 110, y: 0 }, t: 50_110 }, { fullTimestamp: false });
			const binFrame = buildBinaryFrame(CELL_SCHEMA_VERSION, 42, 1, payload);
			peers[0].send(binFrame);

			await waitFor(() => {
				let seenX = NaN;
				ch.sample((key, x) => { if (key === 'other') seenX = x; });
				return seenX === 110;
			});
			// Neither the unstamped update nor short-timestamp cell decoding may latch clockOffset!
			expect(ch.clockOffset).toBe(null);

			// First paint initializes cleanly from the newer 40_100 offset.
			mono = 10_050;
			stepAllFrames();
			expect(frames).toHaveLength(1);
			expect(frames[0].offset).toBe(40_100);
		});

		it.each([
			['stats()', (ch) => expect(ch.stats(mono).clockSynced).toBe(true)],
			['now()', (ch) => expect(ch.now()).toBe(50_000)]
		])('keeps pull-mode first sample bit-for-bit identical with vs without pre-sample %s reads', async (_name, read) => {
			const pendingSyncs = [];
			setupEchoServer((socket, msg) => {
				pendingSyncs.push({ socket, msg });
			});

			connection = client.connect({ url: 'ws://127.0.0.1:' + server.address().port, maxReconnectAttempts: 0 });
			await client.ready();

			const tPlain = makeSocketTransport('pull-plain');
			const tStats = makeSocketTransport('pull-stats');
			const plainUpdates = watchWireTopic('pull-plain');
			const statsUpdates = watchWireTopic('pull-stats');

			mono = 9_900;
			const plain = createSmoothChannel({
				apply: applyMove,
				initial: { x: 0, y: 0 },
				transport: tPlain,
				mode: 'pull',
				interpolationMs: 50,
				extrapolateMs: 200
			});
			const inspected = createSmoothChannel({
				apply: applyMove,
				initial: { x: 0, y: 0 },
				transport: tStats,
				mode: 'pull',
				interpolationMs: 50,
				extrapolateMs: 200
			});
			channels.push(plain, inspected);
			await waitFor(() => pendingSyncs.length === 2);

			mono = 10_000;
			for (const entry of pendingSyncs) {
				sendSyncReply(entry, {
					topic: entry.msg.topic,
					t: 50_000,
					you: 'me',
					ack: 0,
					states: [
						{ key: 'me', state: { x: 0, y: 0 } },
						{ key: 'other', state: { x: 0, y: 0 } }
					]
				});
			}
			await waitFor(() => plain.self === 'me' && inspected.self === 'me');

			// A read before the first pull-mode sample() must not lock the old offset.
			read(inspected);
			expect(inspected.clockOffset).toBe(null);

			mono = 10_010;
			const beforeP = plainUpdates();
			const beforeS = statsUpdates();
			for (const topic of ['pull-plain', 'pull-stats']) {
				peers[0].send(JSON.stringify({
					topic: '__smooth:' + topic,
					event: 'update',
					data: { key: 'other', data: { x: 110, y: 0 } },
					t: 50_110
				}));
			}
			await waitFor(() => plainUpdates() > beforeP && statsUpdates() > beforeS);

			mono = 10_050;
			let plainX = NaN;
			let statsX = NaN;
			plain.sample((key, x) => { if (key === 'other') plainX = x; }, mono);
			inspected.sample((key, x) => { if (key === 'other') statsX = x; }, mono);

			expect(plainX).toBeCloseTo(100, 6);
			expect(Object.is(statsX, plainX)).toBe(true);
			expect(Object.is(inspected.clockOffset, plain.clockOffset)).toBe(true);
		});

		it('keeps the clock and render loop healthy when an onFrame callback throws', async () => {
			setupEchoServer((socket, msg) => {
				sendSyncReply({ socket, msg }, {
					topic: msg.topic,
					t: 50_000 + (mono - 10_000),
					you: 'me',
					ack: 0,
					states: [
						{ key: 'me', state: { x: 0, y: 0 } },
						{ key: 'other', state: { x: 0, y: 0 } }
					]
				});
			});

			connection = client.connect({ url: 'ws://127.0.0.1:' + server.address().port, maxReconnectAttempts: 0 });
			await client.ready();

			const transport = makeSocketTransport('throw-loop');
			const updates = watchWireTopic('throw-loop');
			const ch = createSmoothChannel({
				apply: applyMove,
				initial: { x: 0, y: 0 },
				transport,
				interpolationMs: 50
			});
			channels.push(ch);
			await waitFor(() => ch.self === 'me');

			let calls = 0;
			const seen = [];
			ch.onFrame((_local, remote) => {
				calls++;
				if (calls === 1) throw new Error('render boom');
				seen.push(remote.get('other').x);
			});

			const errors = lateErrors();
			stepAllFrames();
			await waitFor(() => errors.length === 1);
			expect(errors[0].message).toBe('render boom');
			expect(ch.clockOffset).toBe(40_000);
			// rAF remained scheduled despite the throw on frame 1.
			expect(rafs.size).toBe(1);

			mono += 50;
			const before = updates();
			peers[0].send(JSON.stringify({
				topic: '__smooth:throw-loop',
				event: 'update',
				data: { key: 'other', data: { x: 50, y: 0 } },
				t: 50_050
			}));
			await waitFor(() => updates() > before);

			mono += 50;
			stepAllFrames();
			expect(seen).toHaveLength(1);
			expect(seen[0]).toBeCloseTo(50, 5);
			expect(ch.clockOffset).toBe(40_000);
		});
	});

	describe('interrupted fresh resync roster clearing', () => {
		/** A pull-mode channel whose sync replies the test sends by hand. */
		async function openRosterChannel(topicName) {
			const heldSyncs = [];
			setupEchoServer((socket, msg) => heldSyncs.push({ socket, msg }));
			connection = client.connect({ url: 'ws://127.0.0.1:' + server.address().port, reconnectInterval: 10 });
			await client.ready();
			const transport = makeSocketTransport(topicName);
			const ch = createSmoothChannel({ apply: applyMove, initial: { x: 0, y: 0 }, transport, mode: 'pull' });
			channels.push(ch);
			return {
				heldSyncs, transport, ch,
				// Only a stamped reply names the server clock, so after one without a
				// stamp the clock is known only when a soft resume has kept it.
				replyStates: (entry, states, stamped = entry === heldSyncs[0]) => sendSyncReply(entry, {
					topic: entry.msg.topic, ...(stamped && { t: 90_000 + mono }), you: 'me', ack: 0, states
				}),
				remoteKeys: () => {
					const keys = [];
					ch.sample((key) => keys.push(key));
					return keys;
				}
			};
		}

		it('keeps resync fresh across hide/show before reply, clears removed entities, and restores soft resume afterward', async () => {
			const { heldSyncs, transport, ch, replyStates, remoteKeys } = await openRosterChannel('resync-vis');

			// Initial fresh sync establishes 'removed' and 'kept'.
			await waitFor(() => heldSyncs.length === 1);
			replyStates(heldSyncs[0], [
				{ key: 'me', state: { x: 0, y: 0 } },
				{ key: 'removed', state: { x: 10, y: 0 } },
				{ key: 'kept', state: { x: 20, y: 0 } }
			]);
			await waitFor(() => remoteKeys().length === 2);
			expect(remoteKeys().sort()).toEqual(['kept', 'removed']);

			// Explicit fresh resync requested after server removes 'removed'.
			ch.resync();
			await waitFor(() => heldSyncs.length === 2);

			// Hide and show BEFORE sync #2 replies -> interrupts the fresh resync.
			fireVisibility(true);
			fireVisibility(false);
			await waitFor(() => heldSyncs.length === 3);

			// Deliver stale sync #2 (still mentioning 'removed') first: must be ignored.
			replyStates(heldSyncs[1], [
				{ key: 'me', state: { x: 0, y: 0 } },
				{ key: 'removed', state: { x: 99, y: 0 } },
				{ key: 'kept', state: { x: 20, y: 0 } }
			]);
			await waitFor(() => transport.receivedReqIds.has(heldSyncs[1].msg.reqId));
			await Promise.resolve();

			// Deliver active sync #3 omitting 'removed': MUST run as fresh and drop 'removed'!
			replyStates(heldSyncs[2], [
				{ key: 'me', state: { x: 0, y: 0 } },
				{ key: 'kept', state: { x: 25, y: 0 } }
			]);
			await waitFor(() => remoteKeys().length === 1);
			expect(remoteKeys()).toEqual(['kept']);
			expect(ch.clockOffset).toBeNull();

			// Another complete fresh one, with a stamp: a LATER hide/show MUST select soft
			// again, which keeps the clock and drops who is not in the reply.
			ch.resync();
			await waitFor(() => heldSyncs.length === 4);
			replyStates(heldSyncs[3], [
				{ key: 'me', state: { x: 0, y: 0 } },
				{ key: 'kept', state: { x: 25, y: 0 } },
				{ key: 'left', state: { x: 26, y: 0 } }
			], true);
			await waitFor(() => remoteKeys().length === 2);
			const offset = ch.clockOffset;
			expect(offset).toBeTypeOf('number');
			fireVisibility(true);
			fireVisibility(false);
			await waitFor(() => heldSyncs.length === 5);
			replyStates(heldSyncs[4], [
				{ key: 'me', state: { x: 0, y: 0 } },
				{ key: 'kept', state: { x: 25, y: 0 } },
				{ key: 'soft-added', state: { x: 30, y: 0 } }
			]);
			await waitFor(() => remoteKeys().includes('soft-added'));
			expect(remoteKeys().sort()).toEqual(['kept', 'soft-added']);
			expect(ch.clockOffset).toBe(offset);
		});

		it('stays fresh across double hide/show before the fresh reply arrives', async () => {
			const { heldSyncs, transport, ch, replyStates, remoteKeys } = await openRosterChannel('resync-double');

			await waitFor(() => heldSyncs.length === 1);
			replyStates(heldSyncs[0], [
				{ key: 'me', state: { x: 0, y: 0 } },
				{ key: 'ghost', state: { x: 5, y: 5 } }
			]);
			await waitFor(() => remoteKeys().length === 1);

			// Explicit fresh resync interrupted TWICE by hide/show before any reply lands.
			ch.resync();
			await waitFor(() => heldSyncs.length === 2);
			fireVisibility(true);
			fireVisibility(false);
			await waitFor(() => heldSyncs.length === 3);
			fireVisibility(true);
			fireVisibility(false);
			await waitFor(() => heldSyncs.length === 4);

			replyStates(heldSyncs[3], [{ key: 'me', state: { x: 0, y: 0 } }]);
			await waitFor(() => remoteKeys().length === 0);
			expect(ch.clockOffset).toBeNull();
		});

		it('stays fresh when hide/show interrupts the resync an overflow started', async () => {
			const { heldSyncs, ch, replyStates, remoteKeys } = await openRosterChannel('resync-overflow');

			await waitFor(() => heldSyncs.length === 1);
			replyStates(heldSyncs[0], [
				{ key: 'me', state: { x: 0, y: 0 } },
				{ key: 'ghost', state: { x: 5, y: 5 } }
			]);
			await waitFor(() => remoteKeys().length === 1);

			for (let i = 0; i < 1000 && !ch.overflowed; i++) ch.command({ dx: 1 });
			expect(ch.overflowed).toBe(true);
			await waitFor(() => heldSyncs.length === 2);
			fireVisibility(true);
			fireVisibility(false);
			await waitFor(() => heldSyncs.length === 3);

			replyStates(heldSyncs[2], [{ key: 'me', state: { x: 0, y: 0 } }]);
			await waitFor(() => !ch.overflowed);
			expect(remoteKeys()).toEqual([]);
			expect(ch.clockOffset).toBeNull();
		});

		it('stays fresh across a socket reconnect or failed fresh reply followed by hide/show', async () => {
			const { heldSyncs, transport, ch, replyStates, remoteKeys } = await openRosterChannel('resync-reconn');

			await waitFor(() => heldSyncs.length === 1);
			replyStates(heldSyncs[0], [
				{ key: 'me', state: { x: 0, y: 0 } },
				{ key: 'ghost', state: { x: 5, y: 5 } }
			]);
			await waitFor(() => remoteKeys().length === 1);

			// Failed fresh reply (null) leaves fresh required on the next hide/show.
			ch.resync();
			await waitFor(() => heldSyncs.length === 2);
			sendSyncReply(heldSyncs[1], null);
			await waitFor(() => transport.receivedReqIds.has(heldSyncs[1].msg.reqId));
			await Promise.resolve();

			fireVisibility(true);
			fireVisibility(false);
			await waitFor(() => heldSyncs.length === 3);
			replyStates(heldSyncs[2], [
				{ key: 'me', state: { x: 0, y: 0 } },
				{ key: 'reborn', state: { x: 7, y: 0 } }
			]);
			await waitFor(() => remoteKeys().join(',') === 'reborn');
			expect(ch.clockOffset).toBeNull();

			// Start fresh resync, then drop socket before reply arrives -> reconnect stays fresh.
			ch.resync();
			await waitFor(() => heldSyncs.length === 4);
			peers[0].terminate();

			await waitFor(() => heldSyncs.length === 5);
			replyStates(heldSyncs[4], [{ key: 'me', state: { x: 0, y: 0 } }]);
			await waitFor(() => remoteKeys().length === 0);
			expect(ch.clockOffset).toBeNull();
		});

		it('ignores a stale soft reply when explicit fresh resync is requested while soft is in flight or while hidden', async () => {
			const { heldSyncs, transport, ch, replyStates, remoteKeys } = await openRosterChannel('resync-stale-soft');

			// Establish initial roster with 'ghost'.
			await waitFor(() => heldSyncs.length === 1);
			replyStates(heldSyncs[0], [
				{ key: 'me', state: { x: 0, y: 0 } },
				{ key: 'ghost', state: { x: 5, y: 5 } }
			]);
			await waitFor(() => remoteKeys().length === 1);

			// Case A: Hide/show starts a soft sync (#2); before it replies, explicit ch.resync()
			// demands fresh (#3). Stale soft #2 arrives first and must be ignored.
			fireVisibility(true);
			fireVisibility(false);
			await waitFor(() => heldSyncs.length === 2);

			ch.resync();
			await waitFor(() => heldSyncs.length === 3);

			// Stale soft reply #2 arrives carrying 'from-stale-soft': confirm delivery, must be ignored!
			replyStates(heldSyncs[1], [
				{ key: 'me', state: { x: 0, y: 0 } },
				{ key: 'from-stale-soft', state: { x: 1, y: 1 } }
			]);
			await waitFor(() => transport.receivedReqIds.has(heldSyncs[1].msg.reqId));
			await Promise.resolve();
			expect(remoteKeys()).toEqual(['ghost']);

			// Active fresh reply #3 arrives omitting 'ghost': clears 'ghost' cleanly.
			replyStates(heldSyncs[2], [
				{ key: 'me', state: { x: 0, y: 0 } },
				{ key: 'fresh-only', state: { x: 2, y: 2 } }
			]);
			await waitFor(() => remoteKeys().join(',') === 'fresh-only');
			expect(ch.clockOffset).toBeNull();

			// Case B: Explicit ch.resync() called while hidden ('suspended') forces
			// the subsequent refocus to run a fresh rebuild instead of soft.
			fireVisibility(true);
			ch.resync();
			fireVisibility(false);
			await waitFor(() => heldSyncs.length === 4);
			replyStates(heldSyncs[3], [{ key: 'me', state: { x: 0, y: 0 } }]);
			await waitFor(() => remoteKeys().length === 0);
			expect(ch.clockOffset).toBeNull();
		});
	});
});
