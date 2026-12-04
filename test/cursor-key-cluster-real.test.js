// Two first-time movers on separate native I/O workers publish to one real cursor store.
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { connect, ready } from '../src/client.js';
import { cursor } from '../src/plugins/cursor/client.js';
import { applyEvent, mergeOutput } from '../src/plugins/cursor/decode.js';
import { buildFixtureOnce } from './helpers/fixture-build.js';
import { connectRealClient, EVAL_TIME_ENV, freePort, hasUWS } from './helpers/real-runtime.js';

(hasUWS ? describe : describe.skip)('cursor keys across native relay workers', () => {
	let child, observer, unsubscribe, unsubscribeBase;
	const peers = [];
	const topic = 'cross-worker-board';

	beforeAll(() => { expect(buildFixtureOnce('default')).toBe(true); }, 400000);
	afterEach(async () => {
		unsubscribe?.();
		unsubscribeBase?.();
		observer?.close();
		for (const peer of peers.splice(0)) peer.close();
		if (child && child.exitCode === null && child.signalCode === null) {
			const exited = once(child, 'exit');
			child.kill('SIGKILL');
			await exited;
		}
	});

	async function boot() {
		const port = await freePort();
		const env = { ...process.env };
		for (const name of EVAL_TIME_ENV) delete env[name];
		delete env.NOTIFY_SOCKET;
		delete env.SOCKET_PATH;
		Object.assign(env, { HOST: '127.0.0.1', PORT: String(port), CLUSTER_MODE: 'acceptor', CLUSTER_WORKERS: '2' });
		const entry = fileURLToPath(new URL('./fixture/build/index.js', import.meta.url));
		child = spawn(process.execPath, [entry], { env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
		let output = '';
		for (const stream of [child.stdout, child.stderr]) stream.on('data', data => { output += data.toString(); });
		await vi.waitFor(() => {
			if (child.exitCode !== null) throw new Error('cluster exited: ' + output);
			expect(output).toContain('Acceptor listening');
			expect(new Set([...output.matchAll(/Worker thread (\d+) registered/g)].map(match => match[1])).size).toBe(2);
		}, { timeout: 20000 });
		return 'ws://127.0.0.1:' + port + '/ws';
	}

	async function subscribeBase(peer, room) {
		peer.send({ type: 'subscribe', topic: room, ref: 1 });
		expect(await peer.waitFor(frame => frame?.type === 'subscribed' && frame.topic === room && frame.ref === 1)).not.toBeNull();
	}

	async function mover(url, name, otherThread) {
		for (let attempt = 0; attempt < 12; attempt++) {
			const peer = await connectRealClient(url, { headers: { cookie: 'token=' + name } });
			peers.push(peer);
			peer.send({ type: 'whoami', nonce: 1 });
			const who = await peer.waitFor(frame => frame?.event === 'whoami' && frame.data.nonce === 1, 4000);
			expect(who).not.toBeNull();
			const thread = who.parsed.data.threadId;
			expect(thread).toBeGreaterThan(0);
			if (thread === otherThread) continue;
			await subscribeBase(peer, topic);
			peer.send({ type: 'cursor-snapshot', topic });
			const you = await peer.waitFor(frame => frame?.topic === '__cursor:' + topic && frame.event === 'you', 4000);
			expect(you).not.toBeNull();
			return { peer, thread, key: you.parsed.data.key };
		}
		throw new Error('Could not place the second mover on the other I/O worker');
	}

	it('keeps both first movers visible and removes only the departing cursor', async () => {
		const url = await boot();
		// Allocate the first cursor on each worker before the observer opens a third socket.
		const first = await mover(url, 'alpha');
		const second = await mover(url, 'bravo', first.thread);
		expect(second.thread).not.toBe(first.thread);

		observer = connect({ url });
		let baseReady = false;
		unsubscribeBase = observer.on(topic).subscribe(frame => { baseReady = frame?.event === 'base-ready'; });
		await ready();
		await vi.waitFor(() => {
			if (!baseReady) observer.send({ type: 'broadcast', topic, event: 'base-ready', payload: true });
			expect(baseReady).toBe(true);
		}, { timeout: 4000 });
		const store = cursor(topic);
		let latest, observerKey;
		unsubscribe = store.subscribe(value => { latest = value; });
		const stopSelf = store.self.subscribe(value => { observerKey = value; });
		try {
			await vi.waitFor(() => expect(observerKey).toBeTypeOf('string'), { timeout: 4000 });
		} finally { stopSelf(); }

		first.peer.send({ type: 'cursor', topic, data: { x: 11, y: 1 } });
		await vi.waitFor(() => expect(latest.get(first.key)?.data.x).toBe(11), { timeout: 4000 });
		second.peer.send({ type: 'cursor', topic, data: { x: 22, y: 2 } });
		await vi.waitFor(() => expect(latest.get(second.key)?.data.x).toBe(22), { timeout: 4000 });
		expect(first.key).not.toBe(second.key);
		expect(latest.size).toBe(2);
		expect(latest.get(first.key).user.name).toBe('alpha');
		expect(latest.get(second.key).user.name).toBe('bravo');

		first.peer.close();
		await vi.waitFor(() => expect(latest.has(first.key)).toBe(false), { timeout: 4000 });
		expect(latest.size).toBe(1);
		expect(latest.get(second.key)).toMatchObject({ user: { name: 'bravo' }, data: { x: 22, y: 2 } });
	}, 60000);

	it('delivers a remote mover to a late observer on another worker via the 30 s roster confirmation and movement', async () => {
		const url = await boot();
		const lateTopic = 'cross-worker-late-board';
		const cursorTopic = '__cursor:' + lateTopic;

		// Connect mover on worker A and move BEFORE the observer subscribes, so its
		// initial `join` already fired and it sits only in worker A's local roster.
		const moverPeer = await connectRealClient(url, { headers: { cookie: 'token=alpha' } });
		peers.push(moverPeer);
		moverPeer.send({ type: 'whoami', nonce: 1 });
		const moverWho = await moverPeer.waitFor(frame => frame?.event === 'whoami' && frame.data.nonce === 1, 4000);
		expect(moverWho).not.toBeNull();
		const moverThread = moverWho.parsed.data.threadId;

		await subscribeBase(moverPeer, lateTopic);
		moverPeer.send({ type: 'cursor-snapshot', topic: lateTopic });
		const moverYou = await moverPeer.waitFor(frame => frame?.topic === cursorTopic && frame.event === 'you', 4000);
		expect(moverYou).not.toBeNull();
		const moverKey = moverYou.parsed.data.key;

		moverPeer.send({ type: 'cursor', topic: lateTopic, data: { x: 11, y: 1 } });
		const moverJoined = await moverPeer.waitFor(
			frame => frame?.topic === cursorTopic && frame.event === 'join' && frame.data?.key === moverKey,
			4000
		);
		expect(moverJoined).not.toBeNull();
		const moverFirstMove = await moverPeer.waitFor(frame => {
			if (frame?.topic !== cursorTopic) return false;
			if (frame.event === 'update') return frame.data?.key === moverKey && frame.data?.data?.x === 11;
			if (frame.event === 'bulk' && Array.isArray(frame.data)) {
				return frame.data.some(entry => entry.key === moverKey && entry.data?.x === 11);
			}
			return false;
		}, 4000);
		expect(moverFirstMove).not.toBeNull();

		// Now open a late observer specifically on worker B (the other I/O worker).
		let lateObserver = null;
		for (let attempt = 0; attempt < 16; attempt++) {
			const candidate = await connectRealClient(url, { headers: { cookie: 'token=observer' } });
			peers.push(candidate);
			candidate.send({ type: 'whoami', nonce: 2 });
			const who = await candidate.waitFor(frame => frame?.event === 'whoami' && frame.data.nonce === 2, 4000);
			if (who && who.parsed.data.threadId !== moverThread) {
				lateObserver = candidate;
				break;
			}
		}
		expect(lateObserver).not.toBeNull();

		const state = { positionMap: new Map(), userMap: new Map(), timestamps: new Map(), rosterSeen: new Map() };
		let appliedCount = 0;
		const drainObserverFrames = () => {
			for (; appliedCount < lateObserver.frames.length; appliedCount++) {
				let parsed;
				try { parsed = JSON.parse(lateObserver.frames[appliedCount]); } catch { continue; }
				if (parsed && parsed.topic === cursorTopic && typeof parsed.event === 'string') {
					applyEvent(state, { event: parsed.event, data: parsed.data });
				}
			}
		};

		// Worker B's initial snapshot catalog contains only worker B's local movers,
		// so the remote mover on worker A is absent initially.
		await subscribeBase(lateObserver, lateTopic);
		lateObserver.send({ type: 'cursor-snapshot', topic: lateTopic });
		const catalogFrame = await lateObserver.waitFor(frame => frame?.topic === cursorTopic && frame.event === 'catalog', 4000);
		expect(catalogFrame).not.toBeNull();
		expect(catalogFrame.parsed.data.some(entry => entry.key === moverKey)).toBe(false);
		drainObserverFrames();
		expect(mergeOutput(state).has(moverKey)).toBe(false);

		// A subsequent movement from worker A relays to worker B (still withheld until
		// metadata arrives via worker A's periodic roster confirmation).
		moverPeer.send({ type: 'cursor', topic: lateTopic, data: { x: 22, y: 2 } });
		const moveFrame = await lateObserver.waitFor(frame => {
			if (frame?.topic !== cursorTopic) return false;
			if (frame.event === 'update') return frame.data?.key === moverKey && frame.data?.data?.x === 22;
			if (frame.event === 'bulk' && Array.isArray(frame.data)) {
				return frame.data.some(entry => entry.key === moverKey && entry.data?.x === 22);
			}
			return false;
		}, 4000);
		expect(moveFrame).not.toBeNull();
		drainObserverFrames();
		expect(state.positionMap.get(moverKey)).toEqual({ x: 22, y: 2 });
		expect(mergeOutput(state).has(moverKey)).toBe(false);

		// Worker A's next 30 s roster confirmation supplies the remote mover's metadata.
		const rosterFrame = await lateObserver.waitFor(
			frame => frame?.topic === cursorTopic && frame.event === 'roster' && Array.isArray(frame.data) && frame.data.some(entry => entry.key === moverKey),
			40000
		);
		expect(rosterFrame).not.toBeNull();
		drainObserverFrames();
		expect(mergeOutput(state).get(moverKey)).toEqual({ user: { name: 'alpha' }, data: { x: 22, y: 2 } });

		// Further movement updates the now-confirmed remote mover immediately.
		moverPeer.send({ type: 'cursor', topic: lateTopic, data: { x: 33, y: 3 } });
		const nextMove = await lateObserver.waitFor(frame => {
			if (frame?.topic !== cursorTopic) return false;
			if (frame.event === 'update') return frame.data?.key === moverKey && frame.data?.data?.x === 33;
			if (frame.event === 'bulk' && Array.isArray(frame.data)) {
				return frame.data.some(entry => entry.key === moverKey && entry.data?.x === 33);
			}
			return false;
		}, 4000);
		expect(nextMove).not.toBeNull();
		drainObserverFrames();
		expect(mergeOutput(state).get(moverKey)).toEqual({ user: { name: 'alpha' }, data: { x: 33, y: 3 } });
	}, 60000);
});
