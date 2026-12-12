import { beforeAll, afterAll, describe, expect, it } from 'vitest';
import { parseBinaryFrame } from '../src/runtime/wire.js';
import { Worker } from 'node:worker_threads';
import { hasUWS, startRealRuntime, connectRealClient } from './helpers/real-runtime.js';
import { buildFixtureOnce } from './helpers/fixture-build.js';

const suite = hasUWS ? describe : describe.skip;
const helperUrl = new URL('./helpers/real-runtime.js', import.meta.url).href;
const lifecycleUrl = new URL('./fixture/build-delivery-reentrant/handler/lifecycle.js', import.meta.url).href;
const workerSource = `
import { parentPort } from 'node:worker_threads';
const { startRealRuntime } = await import(${JSON.stringify(helperUrl)});
const runtime = await startRealRuntime({ variant: 'deliveryreentrant' });
const lifecycle = await import(${JSON.stringify(lifecycleUrl)});
parentPort.on('message', async (msg) => {
	if (msg.type === 'relay-forward') {
		for (const m of msg.messages) lifecycle.relayPublish(m.topic, m.envelope, m.compress, m.seq, m.capability, m.event, m.data, m.origin, m.ord, m.birth, m.generation, m.epoch);
	}
	if (msg.type === 'relay-forward-batch') lifecycle.relayPublishBatched(msg.events, msg.compress);
	if (msg.type === 'runtime-stop') {
		await runtime.stop();
		parentPort.postMessage({ type: 'runtime-stopped' });
		parentPort.close();
	}
});
parentPort.postMessage({ type: 'runtime-ready', wsUrl: runtime.wsUrl });
`;

async function until(check, detail) {
	const deadline = Date.now() + 3000;
	while (!check()) {
		if (Date.now() > deadline) throw new Error(detail);
		await new Promise(resolve => setTimeout(resolve, 10));
	}
}

async function bootWorker() {
	const worker = new Worker(new URL('data:text/javascript,' + encodeURIComponent(workerSource)));
	let timer;
	try {
		const ready = await new Promise((resolve, reject) => {
			timer = setTimeout(() => reject(new Error('runtime worker did not become ready')), 30000);
			worker.once('error', reject);
			worker.on('message', msg => { if (msg.type === 'runtime-ready') resolve(msg); });
		});
		return { worker, wsUrl: ready.wsUrl };
	} catch (error) { await worker.terminate(); throw error; }
	finally { clearTimeout(timer); }
}

async function connect(url, id, topic, caps = []) {
	const client = await connectRealClient(url, { headers: { cookie: 'token=' + id } });
	client.records = [];
	client.ws.on('message', (data, binary) => {
		if (binary) {
			const frame = parseBinaryFrame(data);
			if (!frame) throw new Error('Expected a binary topic frame');
			client.records.push({ ...JSON.parse(new TextDecoder().decode(frame.payload)), transport: 'binary' });
		} else {
			const frame = JSON.parse(data.toString());
			if (frame.type === 'batch') client.records.push(...frame.events.map(event => ({ ...event, transport: 'text' })));
			else client.records.push({ ...frame, transport: 'text' });
		}
	});
	client.send({ type: 'hello', caps: ['batch', ...caps] });
	client.send({ type: 'subscribe', topic, ref: id });
	try {
		expect(await client.waitFor(frame => frame?.type === 'subscribed' && frame.ref === id, 3000)).not.toBeNull();
		return client;
	} catch (error) { client.close(); throw error; }
}

const eventsFor = (client, nonce) => client.records.filter(frame => frame?.event !== 'queued-result' && (frame?.nonce === nonce || frame?.data?.nonce === nonce));

suite('authorization reentrancy through the production runtime and relay', () => {
	let origin, sibling;
	const clients = [];
	beforeAll(async () => {
		expect(buildFixtureOnce('deliveryreentrant')).toBe(true);
		origin = await bootWorker();
		sibling = await bootWorker();
		// Actual worker producer messages, forwarded without changing their
		// payload/order through the sibling runtime's actual receive entry.
		origin.worker.on('message', msg => {
			if (msg.type === 'publish-batch') sibling.worker.postMessage({ type: 'relay-forward', messages: msg.messages });
			if (msg.type === 'publish-batched') sibling.worker.postMessage({ type: 'relay-forward-batch', events: msg.events, compress: msg.compress });
		});
	}, 400000);
	afterAll(async () => {
		for (const client of clients) client.close();
		for (const node of [origin, sibling]) {
			if (!node) continue;
			let timer;
			await new Promise(resolve => {
				timer = setTimeout(resolve, 2000);
				node.worker.on('message', msg => { if (msg.type === 'runtime-stopped') resolve(); });
				node.worker.postMessage({ type: 'runtime-stop' });
			});
			clearTimeout(timer);
			await node.worker.terminate();
		}
	});

	it.each([
		['publish', []],
		['wire-json', []],
		['wire-stateless', ['ordering.stateless:1']],
		['wire-shared', ['ordering.shared:1']],
		['wire-stateful', ['ordering.stateful:1']],
		['wire-batch', ['ordering.stateful:1']],
		['batch', []],
		['cached-publish', []],
		['cached-topic', []]
	])('keeps a policy publish after the outer %s on a sibling worker', async (mode, caps) => {
		const topic = mode === 'cached-topic' ? 'cached-helper' : 'relay-' + mode;
		const local = await connect(origin.wsUrl, 'origin-' + mode, topic, caps);
		clients.push(local);
		const remote = await connect(sibling.wsUrl, 'sibling-' + mode, topic);
		clients.push(remote);
		local.send({ type: 'publish-ordered', mode, topic, nonce: mode, nestedMode: mode });
		await until(() => eventsFor(remote, mode).length >= 2, 'sibling did not receive both frames for ' + mode);
		// The oracle is what the remote client receives, not what a mocked
		// relay sender was called with. Sequence order is checked as well.
		const frames = eventsFor(remote, mode);
		expect(frames.map(frame => frame.event)).toEqual(['outer', 'nested']);
		expect(frames.map(frame => frame.seq)).toEqual([1, 2]);
		local.close(); remote.close();
	});
});

suite('stateful codec order during a policy-issued publish', () => {
	let server;
	const clients = [];
	beforeAll(async () => { server = await startRealRuntime({ variant: 'deliveryreentrant' }); }, 400000);
	afterAll(async () => { for (const client of clients) client.close(); await server?.stop(); });

	it('encodes each recipient in exactly the order its client receives the frames', async () => {
		const topic = 'stateful-nesting';
		for (const id of ['codec-a', 'codec-b']) clients.push(await connect(server.wsUrl, id, topic, ['ordering.stateful:1']));
		clients[0].send({ type: 'publish-ordered', mode: 'wire-stateful', topic, nonce: 'codec-order', nestedWire: true });
		for (const client of clients) {
			await until(() => eventsFor(client, 'codec-order').length >= 2, 'client did not receive both stateful frames');
			expect(eventsFor(client, 'codec-order').map(frame => [frame.event, frame.ordinal])).toEqual([
				['outer', 1], ['nested', 2]
			]);
		}
	});

	it.each(['send-wire', 'send-wire-batch'])('defers %s encoding for a later outer recipient', async (nestedMode) => {
		const topic = 'nested-' + nestedMode;
		const first = await connect(server.wsUrl, 'first-' + nestedMode, topic, ['ordering.stateful:1']);
		const later = await connect(server.wsUrl, 'later-' + nestedMode, topic, ['ordering.stateful:1']);
		clients.push(first, later);
		first.send({ type: 'publish-ordered', mode: 'wire-stateful', topic, nonce: nestedMode, nestedMode, target: 'later-' + nestedMode });
		const result = await first.waitFor(frame => frame?.event === 'queued-result' && frame.data.nonce === nestedMode, 3000);
		expect(result?.parsed.data.result).toBe(0);
		await until(() => eventsFor(later, nestedMode).length >= 2, 'later recipient did not receive both stateful frames');
		expect(eventsFor(later, nestedMode).map(frame => [frame.event, frame.ordinal])).toEqual([
			['outer', 1], [nestedMode === 'send-wire-batch' ? 'nested-batch' : 'nested', 2]
		]);
		first.close(); later.close();
	});

	it('returns the queued game shape and later delivers after the enclosing publish', async () => {
		const topic = 'nested-game';
		const first = await connect(server.wsUrl, 'first-game', topic);
		const later = await connect(server.wsUrl, 'later-game', topic);
		clients.push(first, later);
		first.send({ type: 'publish-ordered', mode: 'publish', topic, nonce: 'game-order', nestedMode: 'game' });
		const result = await first.waitFor(frame => frame?.event === 'queued-result' && frame.data.nonce === 'game-order', 3000);
		expect(result?.parsed.data.result).toEqual({ seq: null, delivered: 0 });
		await until(() => eventsFor(later, 'game-order').length >= 2, 'game recipient did not receive both frames');
		expect(eventsFor(later, 'game-order').map(frame => [frame.event, frame.seq])).toEqual([['outer', 1], ['nested', 2]]);
		expect(eventsFor(first, 'game-order').map(frame => frame.event)).toEqual(['outer']);
		first.close(); later.close();
	});

	it('poisons a stateful capability when a queued send later drops at the pending-byte bound', async () => {
		const topic = 'nested-drop';
		const first = await connect(server.wsUrl, 'first-drop', topic, ['ordering.stateful:1']);
		const later = await connect(server.wsUrl, 'later-drop', topic, ['ordering.stateful:1']);
		clients.push(first, later);
		first.send({ type: 'publish-ordered', mode: 'wire-stateful', topic, nonce: 'drop-order', nestedMode: 'drop-send-wire', target: 'later-drop' });
		const result = await first.waitFor(frame => frame?.event === 'queued-result' && frame.data.nonce === 'drop-order', 3000);
		expect(result?.parsed.data.result).toBe(0);
		// The first held frame exceeds the configured bound by itself but is
		// admitted; the queued nested send drops and must poison its codec.
		first.send({ type: 'release-held', nonce: 'release-drop' });
		expect(await first.waitFor(frame => frame?.event === 'released' && frame.data.nonce === 'release-drop', 3000)).not.toBeNull();
		await until(() => eventsFor(later, 'drop-order').length >= 1, 'held outer frame did not drain');
		first.send({ type: 'send-after', target: 'later-drop', topic, nonce: 'after-drop' });
		await until(() => eventsFor(later, 'after-drop').length >= 1, 'post-drop fallback did not arrive');
		expect(eventsFor(later, 'drop-order').map(frame => frame.event)).toEqual(['outer']);
		expect(eventsFor(later, 'after-drop').map(frame => [frame.event, frame.transport])).toEqual([['after', 'text']]);
		first.close(); later.close();
	});
});
