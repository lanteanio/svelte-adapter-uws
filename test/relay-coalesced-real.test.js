import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { buildFixtureOnce } from './helpers/fixture-build.js';
import { freePort } from './helpers/real-runtime.js';

const fixtureDir = fileURLToPath(new URL('./fixture', import.meta.url));
const builtEntry = path.join(fixtureDir, 'build', 'index.js');
const require = createRequire(import.meta.url);
let WebSocket;
try { WebSocket = require('ws'); } catch { WebSocket = null; }
let hasUws = true;
try { require.resolve('uWebSockets.js'); } catch { hasUws = false; }
const describeReal = hasUws && WebSocket !== null ? describe : describe.skip;

// platform.relayCoalesced on a real two-worker runtime, driven from outside by
// two clients proven to sit on different worker threads. The fixture's
// `coalesced-broadcast` probe runs the shape a coalesced RPC topic uses:
// sendCoalesced to the publishing worker's own subscribers, then one
// relayCoalesced for the others. What the clients receive is the contract:
// each subscriber gets every value exactly once, the remote frame is
// byte-identical to the local one, and nothing carries a seq.
describeReal('platform.relayCoalesced on a real clustered runtime', () => {
	let child = null;

	beforeAll(() => {
		expect(buildFixtureOnce('default'), 'default fixture failed to build').toBe(true);
	}, 400000);

	afterEach(() => {
		if (child && !child.killed) {
			try { child.kill('SIGKILL'); } catch {}
		}
		child = null;
	});

	async function boot(extraEnv = {}) {
		const port = await freePort();
		let output = '';
		const env = {
			...process.env,
			HOST: '127.0.0.1',
			PORT: String(port),
			CLUSTER_WORKERS: '2',
			CLUSTER_MODE: 'acceptor',
			...extraEnv
		};
		delete env.SSL_CERT;
		delete env.SSL_KEY;
		child = spawn(process.execPath, [builtEntry], {
			cwd: fixtureDir,
			stdio: ['ignore', 'pipe', 'pipe'],
			env
		});
		const ready = await new Promise((resolve) => {
			const scan = (chunk) => {
				output += chunk.toString();
				if (output.includes('Acceptor listening')
					&& [...new Set([...output.matchAll(/Worker thread (\d+) registered/g)].map((m) => m[1]))].length >= 2) resolve(true);
			};
			child.stdout.on('data', scan);
			child.stderr.on('data', scan);
			child.on('exit', () => resolve(false));
			setTimeout(() => resolve(false), 20_000);
		});
		expect(ready, `cluster did not listen\n${output}`).toBe(true);
		return { port, output: () => output };
	}

	let nonce = 0;

	async function connect(port) {
		const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
		/** Parsed frames, and the raw text of each, index-aligned. */
		const frames = [];
		const raw = [];
		ws.on('message', (data) => {
			const text = data.toString();
			try { frames.push(JSON.parse(text)); raw.push(text); } catch {}
		});
		await new Promise((resolve, reject) => {
			ws.once('open', resolve);
			ws.once('error', reject);
		});
		const until = (predicate, label) => new Promise((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error(`timed out waiting for ${label}`)), 10_000);
			const scan = () => {
				const hit = frames.find(predicate);
				if (hit === undefined) return false;
				clearTimeout(timer);
				ws.off('message', scan);
				resolve(hit);
				return true;
			};
			if (!scan()) ws.on('message', scan);
		});
		return {
			ws,
			frames,
			raw,
			until,
			send(message) { ws.send(JSON.stringify(message)); },
			async threadId() {
				const wanted = ++nonce;
				this.send({ type: 'whoami', nonce: wanted });
				const frame = await until(
					(f) => f.topic === 'probe' && f.event === 'whoami' && f.data?.nonce === wanted,
					'whoami'
				);
				return frame.data.threadId;
			},
			close() { try { ws.close(); } catch {} }
		};
	}

	// Parks same-worker landings until the acceptor hands out the other worker.
	async function connectOnDistinctWorkers(port) {
		const a = await connect(port);
		const aThread = await a.threadId();
		const parked = [];
		try {
			for (let attempt = 0; attempt < 12; attempt++) {
				const b = await connect(port);
				if (await b.threadId() !== aThread) return { a, b };
				parked.push(b);
			}
		} finally {
			for (const client of parked) client.close();
		}
		throw new Error(`could not place two clients on distinct workers - 12 connections all landed on thread ${aThread}`);
	}

	async function subscribedPair(port, topic) {
		const { a, b } = await connectOnDistinctWorkers(port);
		for (const client of [a, b]) {
			const ref = ++nonce;
			client.send({ type: 'subscribe', topic, ref });
			await client.until((f) => f.type === 'subscribed' && f.topic === topic, 'subscribed');
		}
		// Prove the cross-worker path end to end before relying on it.
		a.send({ type: 'broadcast', topic, payload: { warmup: true } });
		await b.until((f) => f.topic === topic && f.data?.warmup === true, 'cross-worker warmup');
		return { a, b };
	}

	async function coalesced(client, message) {
		const wanted = ++nonce;
		client.send({ type: 'coalesced-broadcast', nonce: wanted, ...message });
		const ack = await client.until(
			(f) => f.topic === 'probe' && f.event === 'coalesced-ack' && f.data?.nonce === wanted,
			'coalesced ack'
		);
		return ack.data;
	}

	/**
	 * The relay keeps one worker's frames in send order, and a publish shares
	 * relayCoalesced's queue, so once a fence published after the values has
	 * reached both clients every relayed value has either arrived or never will.
	 */
	async function fence(a, b, topic) {
		const id = ++nonce;
		a.send({ type: 'broadcast', topic, payload: { fence: id } });
		await a.until((f) => f.topic === topic && f.data?.fence === id, 'local fence');
		await b.until((f) => f.topic === topic && f.data?.fence === id, 'remote fence');
	}

	const valuesOf = (client, topic) => client.frames.filter((f) => f.topic === topic && f.event === 'coalesced');
	const rawValuesOf = (client, topic) => client.raw.filter((_, i) => client.frames[i].topic === topic && client.frames[i].event === 'coalesced');

	async function deliveryScenario(port) {
		const topic = 'coalesced:room';
		const { a, b } = await subscribedPair(port, topic);
		try {
			const ack = await coalesced(a, { topic, key: 'k', payload: { n: 1 } });
			expect(ack).toEqual({ nonce: ack.nonce, ok: true, relayed: true });
			await fence(a, b, topic);
			// One delivery on each worker: the origin's own sendCoalesced, and the
			// sibling's re-coalesce. A publish fallback would give A a second copy.
			expect(valuesOf(a, topic).map((f) => f.data)).toEqual([{ n: 1 }]);
			expect(valuesOf(b, topic).map((f) => f.data)).toEqual([{ n: 1 }]);
			// Unsequenced, and the same bytes on both sides of the relay.
			expect(rawValuesOf(b, topic)).toEqual(rawValuesOf(a, topic));
			expect(valuesOf(b, topic)[0]).not.toHaveProperty('seq');

			// A burst over two keys keeps per-key order and ends on the latest value.
			for (let n = 2; n <= 6; n++) await coalesced(a, { topic, key: 'k', payload: { n } });
			await coalesced(a, { topic, key: 'other', payload: { other: true } });
			await coalesced(a, { topic, payload: { keyless: true } });
			await fence(a, b, topic);
			const remote = valuesOf(b, topic).map((f) => f.data);
			expect(remote).toEqual(valuesOf(a, topic).map((f) => f.data));
			expect(remote.filter((d) => 'n' in d).map((d) => d.n)).toEqual([1, 2, 3, 4, 5, 6]);
			expect(remote).toContainEqual({ other: true });
			expect(remote).toContainEqual({ keyless: true });
			expect(rawValuesOf(b, topic)).toEqual(rawValuesOf(a, topic));

			// A sibling with no subscriber for the topic receives nothing for it.
			const other = 'coalesced:empty';
			const ackEmpty = await coalesced(a, { topic: other, key: 'k', payload: { n: 1 } });
			expect(ackEmpty.relayed).toBe(true);
			await fence(a, b, topic);
			expect(b.frames.some((f) => f.topic === other)).toBe(false);

			// A value JSON cannot carry throws from the call, as publish would.
			const bad = await coalesced(a, { topic, key: 'k', bigint: true });
			expect(bad).toEqual({ nonce: bad.nonce, ok: false, name: 'TypeError' });
		} finally {
			a.close();
			b.close();
		}
	}

	it('re-coalesces onto the sibling worker over the ring lane, once per subscriber', async () => {
		const server = await boot();
		await deliveryScenario(server.port);
	}, 60_000);

	it('re-coalesces onto the sibling worker over the postMessage lane', async () => {
		const server = await boot({ CLUSTER_RELAY_RING_KB: '0' });
		await deliveryScenario(server.port);
	}, 60_000);

	it('re-coalesces on a backpressured receiver: latest value per topic and key, sent once after the drain', async () => {
		const server = await boot();
		const topicA = 'coalesced:alpha';
		const topicB = 'coalesced:beta';
		const fenceTopic = 'coalesced:observer';
		const { a, b } = await connectOnDistinctWorkers(server.port);
		// An observer on the receiver's worker that keeps reading: what it sees
		// tells the test how far that worker has got, with no fixed sleeps.
		const bThread = await b.threadId();
		let observer = null;
		const parked = [];
		for (let attempt = 0; attempt < 12 && observer === null; attempt++) {
			const candidate = await connect(server.port);
			if (await candidate.threadId() === bThread) observer = candidate;
			else parked.push(candidate);
		}
		for (const client of parked) client.close();
		expect(observer, 'no observer on the receiving worker').not.toBeNull();
		try {
			for (const topic of [topicA, topicB]) {
				const ref = ++nonce;
				b.send({ type: 'subscribe', topic, ref });
				await b.until((f) => f.type === 'subscribed' && f.topic === topic, 'subscribed');
			}
			observer.send({ type: 'subscribe', topic: fenceTopic, ref: ++nonce });
			await observer.until((f) => f.type === 'subscribed' && f.topic === fenceTopic, 'observer subscribed');
			// The receiver stops reading and its server-side buffer goes past
			// maxBackpressure, so every relayed value meets pressure there. Its
			// worker handles the fill before the broadcast that follows it.
			b.ws.pause();
			b.send({ type: 'fill-buffer' });
			b.send({ type: 'broadcast', topic: fenceTopic, payload: { filled: true } });
			await observer.until((f) => f.topic === fenceTopic && f.data?.filled === true, 'buffer filled');
			for (let n = 1; n <= 3; n++) await coalesced(a, { topic: topicA, key: 'k', payload: { n } });
			// Same coalesce key on another topic: a different slot on the receiver.
			await coalesced(a, { topic: topicB, key: 'k', payload: { beta: true } });
			// A publish after the values is relayed behind them: once the observer
			// has it, the receiving worker has queued every value.
			const relayed = ++nonce;
			a.send({ type: 'broadcast', topic: fenceTopic, payload: { relayed } });
			await observer.until((f) => f.topic === fenceTopic && f.data?.relayed === relayed, 'values relayed');
			b.ws.resume();
			await b.until((f) => f.topic === topicA && f.event === 'coalesced' && f.data?.n === 3, 'latest alpha value');
			await b.until((f) => f.topic === topicB && f.event === 'coalesced', 'beta value');
			// Sent after both values arrived, so any further copy would precede it.
			const id = ++nonce;
			a.send({ type: 'broadcast', topic: topicA, payload: { fence: id } });
			await b.until((f) => f.topic === topicA && f.data?.fence === id, 'remote fence');
			expect(valuesOf(b, topicA).map((f) => f.data)).toEqual([{ n: 3 }]);
			expect(valuesOf(b, topicB).map((f) => f.data)).toEqual([{ beta: true }]);
		} finally {
			a.close();
			b.close();
			observer?.close();
		}
	}, 60_000);

	it('applies the relay frame ceiling to the serialized value', async () => {
		const server = await boot({ CLUSTER_RELAY_MAX_FRAME_KB: '4' });
		const topic = 'coalesced:ceiling';
		const { a, b } = await subscribedPair(server.port, topic);
		try {
			const big = 'x'.repeat(6000);
			const ack = await coalesced(a, { topic, key: 'k', payload: { big } });
			expect(ack.ok).toBe(true);
			await coalesced(a, { topic, key: 'k', payload: { small: true } });
			// The key rides the frame beside the value, so a small value under an
			// oversized key is refused too.
			await coalesced(a, { topic, key: 'k'.repeat(6000), payload: { bigKey: true } });
			await coalesced(a, { topic, key: 'k', payload: { last: true } });
			await fence(a, b, topic);
			expect(valuesOf(a, topic).map((f) => Object.keys(f.data)[0])).toEqual(['big', 'small', 'bigKey', 'last']);
			expect(valuesOf(b, topic).map((f) => f.data)).toEqual([{ small: true }, { last: true }]);
			expect(server.output()).toContain('event=cluster-relay.frame-refused');
		} finally {
			a.close();
			b.close();
		}
	}, 60_000);
});
