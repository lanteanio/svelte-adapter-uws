// In-memory presence stays worker-local across a real two-worker cluster:
// diffs and heartbeats publish with `relay: false`, so neither anonymous
// `__conn:N` members nor keyed members leak, overwrite, or delete each other
// across I/O workers.
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { buildFixtureOnce } from './helpers/fixture-build.js';
import { variantOut } from './fixture/variants.js';
import { connectRealClient, EVAL_TIME_ENV, freePort, hasUWS } from './helpers/real-runtime.js';

function topicFrames(peer, topic) {
	const full = '__presence:' + topic;
	const out = [];
	for (const raw of peer.frames) {
		let frame;
		try { frame = JSON.parse(raw); } catch { continue; }
		if (frame?.topic === full) out.push(frame);
	}
	return out;
}

function replayRoster(peer, topic) {
	const roster = new Map();
	for (const frame of topicFrames(peer, topic)) {
		if (frame.event === 'state' && frame.data && typeof frame.data === 'object') {
			roster.clear();
			for (const [k, v] of Object.entries(frame.data)) roster.set(k, v);
		} else if (frame.event === 'diff' && frame.data && typeof frame.data === 'object') {
			if (frame.data.leaves) {
				for (const k of Object.keys(frame.data.leaves)) roster.delete(k);
			}
			if (frame.data.joins) {
				for (const [k, v] of Object.entries(frame.data.joins)) roster.set(k, v);
			}
			if (frame.data.updates) {
				for (const [k, fields] of Object.entries(frame.data.updates)) {
					const prev = roster.get(k);
					if (prev) roster.set(k, { ...prev, ...fields });
				}
			}
		} else if (frame.event === 'heartbeat' && frame.data && typeof frame.data === 'object') {
			for (const [k, v] of Object.entries(frame.data)) roster.set(k, v);
		}
	}
	return Object.fromEntries(roster);
}

const heartbeatCount = (peer, topic) => topicFrames(peer, topic).filter((frame) => frame.event === 'heartbeat').length;

(hasUWS ? describe : describe.skip)('in-memory presence across native cluster workers', () => {
	let child = null;
	const peers = [];

	beforeAll(() => { expect(buildFixtureOnce('presencecluster')).toBe(true); }, 400000);
	afterEach(async () => {
		for (const peer of peers.splice(0)) peer.close();
		if (child && child.exitCode === null && child.signalCode === null) {
			const exited = once(child, 'exit');
			child.kill('SIGKILL');
			await exited;
		}
		child = null;
	});

	async function boot(extraEnv = {}) {
		const port = await freePort();
		const env = { ...process.env };
		for (const name of EVAL_TIME_ENV) delete env[name];
		delete env.NOTIFY_SOCKET;
		delete env.SOCKET_PATH;
		delete env.PRESENCE_BINARY;
		Object.assign(env, {
			HOST: '127.0.0.1',
			PORT: String(port),
			CLUSTER_MODE: 'acceptor',
			CLUSTER_WORKERS: '2',
			...extraEnv
		});
		const entry = fileURLToPath(new URL('./fixture/' + variantOut('presencecluster') + '/index.js', import.meta.url));
		child = spawn(process.execPath, [entry], { env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
		let output = '';
		for (const stream of [child.stdout, child.stderr]) stream.on('data', (data) => { output += data.toString(); });
		await vi.waitFor(() => {
			if (child.exitCode !== null) throw new Error('cluster exited: ' + output);
			expect(output).toContain('Acceptor listening');
			expect(new Set([...output.matchAll(/Worker thread (\d+) registered/g)].map((match) => match[1])).size).toBe(2);
		}, { timeout: 20000 });
		return 'ws://127.0.0.1:' + port + '/ws';
	}

	async function connectOnWorker(url, query, matchThread = () => true) {
		const rejected = [];
		try {
			for (let attempt = 0; attempt < 24; attempt++) {
				const peer = await connectRealClient(url + query);
				peer.send({ type: 'whoami', nonce: 1 });
				const who = await peer.waitFor((frame) => frame?.event === 'whoami' && frame.data.nonce === 1, 4000);
				if (!who) {
					peer.close();
					throw new Error('whoami probe timed out');
				}
				const thread = who.parsed.data.threadId;
				expect(thread).toBeGreaterThan(0);
				if (!matchThread(thread)) {
					// Hold rejected probe sockets open until the target worker
					// accepts one so least-connections balancing rotates.
					rejected.push(peer);
					continue;
				}
				peers.push(peer);
				return { peer, thread };
			}
			throw new Error('Could not place client on the requested I/O worker');
		} finally {
			for (const peer of rejected) peer.close();
		}
	}

	async function watchTopic(peer, topic) {
		// Observers hold an authorized base subscription without joining the roster.
		await subscribe(peer, topic, 'watch');
		peer.send({ type: 'presence-snapshot', topic });
		const state = await peer.waitFor((frame) => frame?.topic === '__presence:' + topic && frame.event === 'state', 4000);
		expect(state, 'watcher never received initial state for ' + topic).not.toBeNull();
		return state.parsed.data;
	}

	async function subscribe(peer, topic, ref) {
		peer.send({ type: 'subscribe', topic, ref });
		const ack = await peer.waitFor((frame) => frame?.type === 'subscribed' && frame.topic === topic && frame.ref === ref, 4000);
		expect(ack, 'subscribe ack for ' + topic).not.toBeNull();
	}

	async function joinTopic(peer, topic, ref) {
		await subscribe(peer, topic, ref);
		const state = await peer.waitFor((frame) => frame?.topic === '__presence:' + topic && frame.event === 'state', 4000);
		expect(state, 'member never received state snapshot for ' + topic).not.toBeNull();
		return state.parsed.data;
	}

	it('isolates worker rosters and prevents anonymous __conn:1 heartbeat overwrite and leave deletion', async () => {
		const url = await boot();
		const topic = 'anon-room';

		const watcherA = await connectOnWorker(url, '?observer=1');
		const watcherB = await connectOnWorker(url, '?observer=1', (thread) => thread !== watcherA.thread);
		expect(watcherB.thread).not.toBe(watcherA.thread);
		expect(await watchTopic(watcherA.peer, topic)).toEqual({});
		expect(await watchTopic(watcherB.peer, topic)).toEqual({});

		// First anonymous member on each worker: both allocate `__conn:1`.
		const anonA = await connectOnWorker(url, '?name=worker-a-anon', (thread) => thread === watcherA.thread);
		const stateA = await joinTopic(anonA.peer, topic, 'join-a');
		expect(stateA).toEqual({ '__conn:1': { name: 'worker-a-anon' } });
		await vi.waitFor(() => {
			expect(replayRoster(watcherA.peer, topic)).toEqual({ '__conn:1': { name: 'worker-a-anon' } });
		}, { timeout: 4000 });

		const anonB = await connectOnWorker(url, '?name=worker-b-anon', (thread) => thread === watcherB.thread);
		const stateB = await joinTopic(anonB.peer, topic, 'join-b');
		expect(stateB).toEqual({ '__conn:1': { name: 'worker-b-anon' } });
		await vi.waitFor(() => {
			expect(replayRoster(watcherB.peer, topic)).toEqual({ '__conn:1': { name: 'worker-b-anon' } });
		}, { timeout: 4000 });

		// Wait for multiple real heartbeats on both workers to confirm neither
		// worker's `__conn:1` heartbeat leaks or overwrites the other.
		await vi.waitFor(() => {
			expect(heartbeatCount(watcherA.peer, topic)).toBeGreaterThanOrEqual(2);
			expect(heartbeatCount(watcherB.peer, topic)).toBeGreaterThanOrEqual(2);
		}, { timeout: 4000 });

		expect(JSON.stringify(topicFrames(watcherA.peer, topic))).not.toContain('worker-b-anon');
		expect(JSON.stringify(topicFrames(watcherB.peer, topic))).not.toContain('worker-a-anon');
		expect(replayRoster(watcherA.peer, topic)).toEqual({ '__conn:1': { name: 'worker-a-anon' } });
		expect(replayRoster(watcherB.peer, topic)).toEqual({ '__conn:1': { name: 'worker-b-anon' } });

		// Closing worker B's `__conn:1` removes it only on worker B; worker A's
		// `__conn:1` remains present and receives no leave diff.
		anonB.peer.close();
		await vi.waitFor(() => {
			expect(topicFrames(watcherB.peer, topic).some((f) => f.event === 'diff' && f.data?.leaves?.['__conn:1'])).toBe(true);
		}, { timeout: 4000 });

		const beatsAfterLeave = heartbeatCount(watcherA.peer, topic);
		await vi.waitFor(() => {
			expect(heartbeatCount(watcherA.peer, topic)).toBeGreaterThanOrEqual(beatsAfterLeave + 2);
		}, { timeout: 4000 });

		expect(topicFrames(watcherA.peer, topic).some((f) => f.event === 'diff' && f.data?.leaves?.['__conn:1'])).toBe(false);
		expect(JSON.stringify(topicFrames(watcherA.peer, topic))).not.toContain('worker-b-anon');
		expect(replayRoster(watcherA.peer, topic)).toEqual({ '__conn:1': { name: 'worker-a-anon' } });
		expect(replayRoster(watcherB.peer, topic)).toEqual({});
	}, 60000);

	it('keeps a keyed user visible on worker A when their second connection on worker B closes', async () => {
		const url = await boot();
		const topic = 'keyed-room';

		const watcherA = await connectOnWorker(url, '?observer=1');
		const watcherB = await connectOnWorker(url, '?observer=1', (thread) => thread !== watcherA.thread);
		expect(await watchTopic(watcherA.peer, topic)).toEqual({});
		expect(await watchTopic(watcherB.peer, topic)).toEqual({});

		const aliceA = await connectOnWorker(url, '?id=alice&name=Alice-A', (thread) => thread === watcherA.thread);
		await joinTopic(aliceA.peer, topic, 'alice-a');
		await vi.waitFor(() => {
			expect(replayRoster(watcherA.peer, topic)).toEqual({ alice: { id: 'alice', name: 'Alice-A' } });
		}, { timeout: 4000 });

		const bobB = await connectOnWorker(url, '?id=bob&name=Bob-B', (thread) => thread === watcherB.thread);
		await joinTopic(bobB.peer, topic, 'bob-b');
		const aliceB = await connectOnWorker(url, '?id=alice&name=Alice-B', (thread) => thread === watcherB.thread);
		await joinTopic(aliceB.peer, topic, 'alice-b');
		await vi.waitFor(() => {
			expect(replayRoster(watcherB.peer, topic)).toEqual({
				bob: { id: 'bob', name: 'Bob-B' },
				alice: { id: 'alice', name: 'Alice-B' }
			});
		}, { timeout: 4000 });

		// Closing alice's worker B connection removes alice only on worker B.
		aliceB.peer.close();
		await vi.waitFor(() => {
			expect(topicFrames(watcherB.peer, topic).some((f) => f.event === 'diff' && f.data?.leaves?.alice)).toBe(true);
		}, { timeout: 4000 });

		const beatsAfterLeave = heartbeatCount(watcherA.peer, topic);
		await vi.waitFor(() => {
			expect(heartbeatCount(watcherA.peer, topic)).toBeGreaterThanOrEqual(beatsAfterLeave + 2);
		}, { timeout: 4000 });

		const framesA = topicFrames(watcherA.peer, topic);
		expect(framesA.some((f) => f.event === 'diff' && f.data?.leaves?.alice)).toBe(false);
		expect(JSON.stringify(framesA)).not.toContain('Bob-B');
		expect(JSON.stringify(framesA)).not.toContain('Alice-B');
		expect(replayRoster(watcherA.peer, topic)).toEqual({ alice: { id: 'alice', name: 'Alice-A' } });
		expect(replayRoster(watcherB.peer, topic)).toEqual({ bob: { id: 'bob', name: 'Bob-B' } });
	}, 60000);

	it('also keeps presence worker-local on the JSON platform.publish fallback (binary: false)', async () => {
		const url = await boot({ PRESENCE_BINARY: '0' });
		const topic = 'json-room';

		const watcherA = await connectOnWorker(url, '?observer=1');
		const watcherB = await connectOnWorker(url, '?observer=1', (thread) => thread !== watcherA.thread);
		expect(await watchTopic(watcherA.peer, topic)).toEqual({});
		expect(await watchTopic(watcherB.peer, topic)).toEqual({});

		const aliceA = await connectOnWorker(url, '?id=alice&name=Alice-A', (thread) => thread === watcherA.thread);
		await joinTopic(aliceA.peer, topic, 'alice-a');
		await vi.waitFor(() => {
			expect(replayRoster(watcherA.peer, topic)).toEqual({ alice: { id: 'alice', name: 'Alice-A' } });
		}, { timeout: 4000 });

		const aliceB = await connectOnWorker(url, '?id=alice&name=Alice-B', (thread) => thread === watcherB.thread);
		await joinTopic(aliceB.peer, topic, 'alice-b');
		await vi.waitFor(() => {
			expect(replayRoster(watcherB.peer, topic)).toEqual({ alice: { id: 'alice', name: 'Alice-B' } });
		}, { timeout: 4000 });

		aliceB.peer.close();
		await vi.waitFor(() => {
			expect(topicFrames(watcherB.peer, topic).some((f) => f.event === 'diff' && f.data?.leaves?.alice)).toBe(true);
		}, { timeout: 4000 });

		const beatsAfterLeave = heartbeatCount(watcherA.peer, topic);
		await vi.waitFor(() => {
			expect(heartbeatCount(watcherA.peer, topic)).toBeGreaterThanOrEqual(beatsAfterLeave + 2);
		}, { timeout: 4000 });

		const framesA = topicFrames(watcherA.peer, topic);
		expect(framesA.some((f) => f.event === 'diff' && f.data?.leaves?.alice)).toBe(false);
		expect(JSON.stringify(framesA)).not.toContain('Alice-B');
		expect(replayRoster(watcherA.peer, topic)).toEqual({ alice: { id: 'alice', name: 'Alice-A' } });
		expect(replayRoster(watcherB.peer, topic)).toEqual({});
	}, 60000);
});
