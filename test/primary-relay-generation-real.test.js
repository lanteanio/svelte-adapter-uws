import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import WebSocket from 'ws';
import { parseBinaryFrame } from '../src/runtime/wire.js';
import { buildFixtureOnce } from './helpers/fixture-build.js';
import { EVAL_TIME_ENV, freePort, hasUWS } from './helpers/real-runtime.js';
import { variantOut } from './fixture/variants.js';

const fixtureDir = fileURLToPath(new URL('./fixture', import.meta.url));
const builtEntry = path.join(fixtureDir, variantOut('relaygeneration'), 'index.js');
const stateUrl = pathToFileURL(path.join(path.dirname(builtEntry), 'handler', 'state.js')).href;
const describeReal = hasUWS ? describe : describe.skip;

function deadline(promise, ms, label) {
	let timer;
	return Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(label)), ms); })])
		.finally(() => clearTimeout(timer));
}

describeReal('generation metadata through the actual cluster primary', () => {
	let child, exited, didExit, output;
	let nonce = 0;
	const clients = new Set();

	beforeAll(() => { expect(buildFixtureOnce('relaygeneration')).toBe(true); }, 400000);

	afterEach(async () => {
		const closed = await Promise.allSettled([...clients].map(client => client.close()));
		if (child && !didExit) {
			// Windows terminates the child immediately. Stop reading its startup
			// pipes before that process can reset a pending read.
			child.stdout.destroy();
			child.stderr.destroy();
			child.kill('SIGTERM');
			try { await deadline(exited, 4000, 'Cluster graceful shutdown deadline'); }
			catch {
				child.kill('SIGKILL');
				await deadline(exited, 2000, 'Owned cluster did not exit after SIGKILL');
			}
		}
		child = null;
		for (const result of closed) if (result.status === 'rejected') throw result.reason;
	});

	async function boot(ringKB = 0) {
		const port = await freePort();
		const env = { ...process.env };
		for (const key of EVAL_TIME_ENV) delete env[key];
		Object.assign(env, { HOST: '127.0.0.1', PORT: String(port), CLUSTER_WORKERS: '2',
			CLUSTER_MODE: 'acceptor', CLUSTER_RELAY_RING_KB: String(ringKB), RESTART_ON_STATE_DIVERGENCE: '0', SHUTDOWN_TIMEOUT: '2' });
		output = '';
		didExit = false;
		child = spawn(process.execPath, [builtEntry], { cwd: fixtureDir, stdio: ['ignore', 'pipe', 'pipe'], env, windowsHide: true });
		exited = new Promise(resolve => {
			child.once('close', (code, signal) => { didExit = true; resolve({ code, signal }); });
			child.once('error', error => { didExit = true; resolve({ error }); });
		});
		await deadline(new Promise((resolve, reject) => {
			const scan = chunk => {
				output = (output + chunk.toString()).slice(-1024 * 1024);
				const workers = new Set([...output.matchAll(/Worker thread (\d+) registered/g)].map(match => match[1]));
				if (output.includes('Acceptor listening') && workers.size === 2) resolve();
			};
			child.stdout.on('data', scan);
			child.stderr.on('data', scan);
			exited.then(result => reject(new Error('Cluster exited during startup: ' + JSON.stringify(result) + '\n' + output)));
		}), 20000, 'Two-worker acceptor did not become ready\n' + output);
		return port;
	}

	async function connect(port) {
		const ws = new WebSocket('ws://127.0.0.1:' + port + '/ws');
		const frames = [];
		const waiters = new Set();
		let fault, closing = false;
		const scan = () => {
			for (const waiter of [...waiters]) {
				const value = frames.find(waiter.predicate);
				if (!fault && value === undefined) continue;
				waiters.delete(waiter); clearTimeout(waiter.timer);
				if (fault) waiter.reject(fault); else waiter.resolve(value);
			}
		};
		const client = {
			ws, frames,
			wait(predicate, label) {
				return new Promise((resolve, reject) => {
					const waiter = { predicate, resolve, reject, timer: null };
					waiter.timer = setTimeout(() => { waiters.delete(waiter); reject(new Error(label + '\n' + output)); }, 5000);
					waiters.add(waiter); scan();
				});
			},
			send(message) { ws.send(JSON.stringify(message)); },
			async ask(command, extra = {}) {
				const wanted = ++nonce;
				this.send({ type: 'primary-generation', command, nonce: wanted, ...extra });
				const answer = await this.wait(frame => frame.topic === 'probe' && frame.event === 'primary-generation' && frame.data?.nonce === wanted, command + ' probe timed out');
				expect(answer.data.ok, JSON.stringify(answer.data)).toBe(true);
				return answer.data;
			},
			async subscribe(topic, caps = []) {
				const ref = ++nonce;
				this.send({ type: 'hello', caps: ['relay.resync:1', 'batch', ...caps] });
				this.send({ type: 'subscribe', topic, ref });
				return this.wait(frame => frame.type === 'subscribed' && frame.topic === topic && frame.ref === ref, 'Subscription was not acknowledged');
			},
			async close() {
				clients.delete(client);
				if (ws.readyState === WebSocket.CLOSED) return;
				closing = true;
				const closed = new Promise(resolve => ws.once('close', resolve));
				ws.close();
				try { await deadline(closed, 1500, 'Client close handshake timed out'); }
				finally { if (ws.readyState !== WebSocket.CLOSED) ws.terminate(); }
			}
		};
		clients.add(client);
		ws.on('message', (data, binary) => {
			if (binary) {
				const parsed = parseBinaryFrame(data);
				if (!parsed) { fault = new Error('Invalid binary topic frame'); scan(); return; }
				frames.push({ ...parsed, tag: data[0] });
				scan();
				return;
			}
			let frame;
			try { frame = JSON.parse(data.toString()); } catch { fault = new Error('Non-JSON probe frame'); scan(); return; }
			const incoming = frame.type === 'batch' ? frame.events : [frame];
			if (!Array.isArray(incoming) || frames.length + incoming.length > 500) { fault = new Error('Probe frame limit exceeded'); scan(); return; }
			frames.push(...(frame.type === 'batch' ? incoming.map(event => ({ ...event, batched: true })) : incoming)); scan();
		});
		ws.on('error', error => { fault = error; scan(); });
		ws.on('close', () => { if (!closing) { fault = new Error('Cluster closed a live test client'); scan(); } });
		await deadline(new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); }), 5000, 'Native client did not open');
		return client;
	}

	async function distinct(port) {
		const source = await connect(port);
		const sourceIdentity = await source.ask('identity');
		const parked = [];
		try {
			for (let attempt = 0; attempt < 12; attempt++) {
				const target = await connect(port);
				const targetIdentity = await target.ask('identity');
				if (sourceIdentity.threadId !== targetIdentity.threadId) {
					for (const identity of [sourceIdentity, targetIdentity]) {
						expect(identity.isMainThread).toBe(false);
						expect(identity.threadId).toBeGreaterThan(0);
						expect(identity.pid).toBe(child.pid);
						expect(identity.stateUrl).toBe(stateUrl);
					}
					return { source, target, origin: sourceIdentity.threadId, receiver: targetIdentity.threadId };
				}
				parked.push(target);
			}
			throw new Error('Twelve retained connections did not reach a distinct cluster worker');
		} finally { await Promise.all(parked.map(client => client.close())); }
	}

	async function snapshot(target, topic, origin) {
		const value = await target.ask('snapshot', { topic, origin });
		expect(value.tracking).toBe(true);
		expect(Number.isFinite(value.attachedAt)).toBe(true);
		return value;
	}

	it.each([0, 256])('carries live replay epochs across workers with relay ring size %i KB', async ringKB => {
		const port = await boot(ringKB);
		const { source, target, origin, receiver } = await distinct(port);
		const topic = 'primary-generation:numbered';
		await target.subscribe(topic, ['relay.generation:1']);
		await target.ask('capture', { topic });
		expect((await source.ask('numbered', { topic })).threadId).toBe(origin);
		const tick = marker => target.wait(frame => frame.topic === topic && frame.data?.marker === marker, 'Missing numbered tick ' + marker);
		expect(await tick(1)).toMatchObject({ seq: 11, epoch: 0 });
		const wireId = await target.wait(frame => frame.type === 'wire-id' && frame.topic === topic, 'Missing wire id');
		const binary = await target.wait(frame => frame.topicId === wireId.id, 'Missing binary payload');
		expect(binary).toMatchObject({ tag: 0x04, schemaVersion: 1, seq: 12, epoch: 4294967295 });
		expect([...binary.payload]).toEqual([2]);
		expect(await tick(3)).toMatchObject({ batched: true, seq: 13, epoch: 101 });
		expect(await tick(4)).toMatchObject({ batched: true, seq: 14, epoch: 102 });
		const captured = await target.ask('captured', { topic });
		expect(captured.threadId).toBe(receiver);
		expect(captured.frames.sort(([a], [b]) => a - b)).toEqual([
			[11, 0, 0], [12, 4294967295, 4294967295], [13, 101, 101], [14, 102, 102]
		]);
	}, 60000);

	it.each(['single', 'publish-batch', 'publish-batched'])('preserves fixed generations through primary %s forwarding and ignores the old generation', async lane => {
		const port = await boot();
		const { source, target, origin, receiver } = await distinct(port);
		expect(receiver).not.toBe(origin);
		const topic = 'primary-generation:' + lane;
		await target.subscribe(topic);
		const initial = await snapshot(target, topic, origin);
		expect(initial.stream).toBeNull();
		const seed = await source.ask('post', { topic, lane, stage: 'seed' });
		expect(seed.threadId).toBe(origin);
		await target.wait(frame => frame.topic === topic && frame.data?.stage === 'seed', 'Primary seed did not reach the other worker');
		const first = await snapshot(target, topic, origin);
		expect(first.stream).toEqual({ generation: 42, birth: seed.birth, w: 1, hi: 1, above: null, holeSince: 0 });
		expect(seed.birth).toBeGreaterThanOrEqual(first.attachedAt);
		expect(first.epoch).toBe(initial.epoch);

		// The physical birth is unchanged. Only the carried generation can retire
		// the old hole without attributing it to this replacement stream.
		await source.ask('post', { topic, lane, stage: 'replace' });
		await target.wait(frame => frame.topic === topic && frame.data?.generation === 43 && frame.data.ord === 1, 'Replacement did not reach the other worker');
		const replacement = await snapshot(target, topic, origin);
		expect(replacement.stream).toEqual({ generation: 43, birth: seed.birth, w: 1, hi: 1, above: null, holeSince: 0 });
		expect(replacement.epoch).not.toBe(first.epoch);
		await target.wait(frame => frame.topic === '__replay:' + topic && frame.event === 'rehydrate', 'Generation replacement did not invalidate the old resume epoch');

		await source.ask('post', { topic, lane, stage: 'finish' });
		await target.wait(frame => frame.topic === topic && frame.data?.generation === 43 && frame.data.ord === 3, 'Ordered current-generation fence did not arrive');
		const final = await snapshot(target, topic, origin);
		expect(final.stream).toEqual({ generation: 43, birth: seed.birth, w: 3, hi: 3, above: null, holeSince: 0 });
		expect(target.frames.filter(frame => frame.topic === topic && frame.event === 'tick').map(frame => [frame.data.generation, frame.data.ord])).toEqual([[42, 1], [42, 3], [43, 1], [42, 99], [43, 2], [43, 3]]);

		// Observe an actual armed reporter tick after the old hole's full grace.
		// The fixture counts original state-hash posts; it never drains the map.
		let settled;
		await expect.poll(async () => {
			settled = await snapshot(target, topic, origin);
			return settled.lastReportAt > final.now + final.graceMs;
		}, { timeout: 6000, interval: 30 }).toBe(true);
		expect(settled.reports).toBeGreaterThan(final.reports);
		expect(settled.stream).toEqual(final.stream);
		expect(settled.epoch).toBe(replacement.epoch);
		const markers = target.frames.filter(frame => frame.topic === '__replay:' + topic);
		expect(markers.map(frame => frame.event)).toEqual(['rehydrate']);
		expect(markers[0].data).toEqual({});
		expect((await target.ask('identity')).threadId).toBe(receiver);
	}, 60000);

	it('keeps one generation across actual public single and batched publishers on different workers', async () => {
		const port = await boot();
		const { source, target, origin } = await distinct(port);
		const topic = 'primary-generation:public';
		await target.subscribe(topic);
		await source.ask('public', { topic, batch: false });
		await target.wait(frame => frame.topic === topic && frame.data?.marker === 'public-1', 'Public single publish did not cross the primary');
		const first = await snapshot(target, topic, origin);
		expect(first.stream).toMatchObject({ generation: 1, w: 1, hi: 1, above: null, holeSince: 0 });
		expect(Number.isFinite(first.stream.birth)).toBe(true);
		await source.ask('public', { topic, batch: true });
		await target.wait(frame => frame.topic === topic && frame.data?.marker === 'public-3', 'Public batched publish did not cross the primary');
		const final = await snapshot(target, topic, origin);
		expect(final.stream).toEqual({ generation: 1, birth: first.stream.birth, w: 3, hi: 3, above: null, holeSince: 0 });
		expect(target.frames.filter(frame => frame.topic === topic && frame.event === 'tick').map(frame => frame.data.marker)).toEqual(['public-1', 'public-2', 'public-3']);
		expect(target.frames.filter(frame => frame.topic === '__replay:' + topic)).toEqual([]);
	}, 60000);
});
