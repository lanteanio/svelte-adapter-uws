// Two first-time movers on separate native I/O workers publish to one real cursor store.
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { connect } from '../src/client.js';
import { cursor } from '../src/plugins/cursor/client.js';
import { buildFixtureOnce } from './helpers/fixture-build.js';
import { connectRealClient, EVAL_TIME_ENV, freePort, hasUWS } from './helpers/real-runtime.js';

(hasUWS ? describe : describe.skip)('cursor keys across native relay workers', () => {
	let child, observer, unsubscribe;
	const peers = [];
	const topic = 'cross-worker-board';

	beforeAll(() => { expect(buildFixtureOnce('default')).toBe(true); }, 400000);
	afterEach(async () => {
		unsubscribe?.();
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
});
