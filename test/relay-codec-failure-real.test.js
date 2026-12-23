import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';
import { buildFixtureOnce } from './helpers/fixture-build.js';
import { EVAL_TIME_ENV, freePort, hasUWS } from './helpers/real-runtime.js';
import { parseBinaryFrame } from '../src/runtime/wire.js';

const FAILURES = { throw: 'encode-threw', invalid: 'invalid-payload', version: 'invalid-version' };
let nonce = 0;
async function until(predicate, label) {
	const deadline = Date.now() + 10000;
	while (Date.now() < deadline) {
		const result = await predicate();
		if (result) return result;
		await new Promise(resolve => setTimeout(resolve, 5));
	}
	throw new Error('Timed out: ' + label);
}
async function command(client, type, event, data = {}) {
	const id = ++nonce;
	client.ws.send(JSON.stringify({ type, nonce: id, ...data }));
	return (await until(() => client.frames.find(frame => !frame.binary && frame.value.event === event && frame.value.data?.nonce === id), event)).value.data;
}
const describeUWS = hasUWS ? describe : describe.skip;
describeUWS('codec failure containment between real workers', () => {
	let child;
	const clients = [];
	const socketErrors = [];
	beforeAll(() => { expect(buildFixtureOnce('relaycodecfailure')).toBe(true); }, 400000);
	afterEach(async () => {
		try {
			await Promise.all(clients.splice(0).map(({ ws }) => {
				if (ws.readyState === WebSocket.CLOSED) return;
				return new Promise(resolve => {
					ws.once('close', resolve);
					ws.terminate();
				});
			}));
		} finally {
			if (child && child.exitCode === null && child.signalCode === null) {
				const exit = once(child, 'exit');
				child.kill('SIGKILL');
				await exit;
			}
			child = null;
		}
		expect(socketErrors.splice(0)).toEqual([]);
	});
	async function boot(ring) {
		const port = await freePort();
		const workerCount = 2;
		const env = { ...process.env };
		for (const name of EVAL_TIME_ENV) delete env[name];
		delete env.NOTIFY_SOCKET;
		delete env.SOCKET_PATH;
		Object.assign(env, { HOST: '127.0.0.1', PORT: String(port), CLUSTER_WORKERS: String(workerCount), CLUSTER_MODE: 'acceptor', CLUSTER_RELAY_RING_KB: ring ? '256' : '0', ORIGIN: 'http://localhost' });
		let output = '';
		child = spawn(process.execPath, [fileURLToPath(new URL('./fixture/build-relay-codec-failure/index.js', import.meta.url))], { env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
		child.stdout.on('data', data => { output += data.toString(); });
		child.stderr.on('data', data => { output += data.toString(); });
		await until(() => {
			if (child.exitCode !== null) throw new Error(output);
			// The acceptor starts listening as soon as the first worker registers.
			const registered = new Set(Array.from(output.matchAll(/Worker thread (\d+) registered/g), match => match[1]));
			return output.includes('Acceptor listening') && registered.size >= workerCount;
		}, 'cluster listen and worker registrations');
		return { port, output: () => output };
	}
	async function connect(port) {
		const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
		const client = { ws, frames: [], thread: null };
		clients.push(client);
		ws.on('error', error => socketErrors.push(error));
		ws.on('message', (data, binary) => client.frames.push({ binary, at: Date.now(), value: binary ? parseBinaryFrame(data) : JSON.parse(data.toString()) }));
		await once(ws, 'open');
		client.thread = (await command(client, 'whoami', 'whoami')).threadId;
		return client;
	}
	async function onWorker(port, predicate) {
		// Retain other landings until teardown so least-loaded assignment moves on.
		for (let i = 0; i < 16; i++) {
			const client = await connect(port);
			if (predicate(client.thread)) return client;
		}
		throw new Error('Could not place clients on the required worker');
	}
	function updates(client, topic) {
		return client.frames.filter(frame => frame.binary || (frame.value.topic === topic && frame.value.event === 'update'));
	}
	function marker(frame) { return frame.binary ? frame.value.payload[0] : frame.value.data.marker; }
	for (const ring of [true, false]) it('brings a publish from a timer to the other worker at once over ' + (ring ? 'rings' : 'postMessage'), async () => {
		const { port } = await boot(ring);
		const origin = await connect(port);
		const receiver = await onWorker(port, id => id !== origin.thread);
		expect((await command(receiver, 'join', 'joined', { topic: 'ticks' })).denial).toBeNull();
		await command(origin, 'tick', 'ticking', { count: 5 });
		await until(() => updates(receiver, 'ticks').length === 5, 'ticks');
		const late = updates(receiver, 'ticks').map(frame => frame.at - frame.value.data.sent).sort((a, b) => a - b);
		expect(late[2], 'ms late: ' + late).toBeLessThan(100);
	}, 60000);
	for (const ring of [true, false]) it('asks the delivery observer of each worker about what goes out there over ' + (ring ? 'rings' : 'postMessage'), async () => {
		const { port } = await boot(ring);
		const origin = await connect(port);
		const receiver = await onWorker(port, id => id !== origin.thread);
		const capability = 'relay.stateless.throw:1';
		for (const client of [origin, receiver]) {
			expect((await command(client, 'join', 'joined', { topic: 'metered' })).denial).toBeNull();
			await command(client, 'observe', 'observing');
		}
		receiver.ws.send(JSON.stringify({ type: 'hello', caps: [capability] }));
		const wire = (options) => command(origin, 'publish', 'published', { topic: 'metered', marker: 4, capability, ...options });
		// What each worker was asked about, and the outcome where it had let the event go out.
		const asked = async (client, count) => {
			const log = [];
			await until(async () => { log.push(...(await command(client, 'observed', 'observed')).log); return log.length >= count; }, 'observed deliveries');
			return log.map(entry => typeof entry === 'boolean' ? entry : [entry.topic, entry.event, entry.data.marker, entry.recipients]);
		};
		const entry = (marker) => ['metered', 'update', marker, 1];
		const told = (...markers) => markers.flatMap(marker => [entry(marker), true]);

		for (const call of ['publish', 'batch', 'relayCoalesced']) await command(origin, 'mixed', 'mixed', { topic: 'metered', call });
		await wire();
		// relayCoalesced leaves the sockets of its own worker to the caller.
		expect(await asked(origin, 14)).toEqual(told(1, 2, 3, 1, 2, 3, 2, 4));
		expect(await asked(receiver, 20)).toEqual(told(1, 2, 3, 1, 2, 3, 1, 2, 3, 4));
		await until(() => updates(receiver, 'metered').length === 10, 'relayed updates');

		// A refusal is one worker's own. The other one still delivers.
		for (const client of [origin, receiver]) {
			const other = client === origin ? receiver : origin;
			for (const { frames } of [origin, receiver]) frames.length = 0;
			await command(origin, 'mixed', 'mixed', { topic: 'metered', call: 'publish', refusedBy: client.thread });
			await wire({ refusedBy: client.thread });
			expect(await asked(client, 4)).toEqual([1, 2, 3, 4].map(entry));
			expect(await asked(other, 8)).toEqual(told(1, 2, 3, 4));
			await until(() => updates(other, 'metered').length === 4, 'updates of the other worker');
			expect(updates(client, 'metered')).toEqual([]);
		}
	}, 60000);
	for (const ring of [true, false]) it('shows server code on the other worker what is published on a topic it watches over ' + (ring ? 'rings' : 'postMessage'), async () => {
		const { port, output } = await boot(ring);
		const origin = await connect(port);
		const watcher = await onWorker(port, id => id !== origin.thread);
		for (const client of [origin, watcher]) await command(client, 'watch', 'watching', { topic: 'flags' });
		const publish = async () => {
			for (const call of ['publish', 'batch', 'relayCoalesced']) await command(origin, 'mixed', 'mixed', { topic: 'flags', call });
			await command(origin, 'publish', 'published', { topic: 'flags', marker: 9, capability: 'relay.stateless.throw:1' });
			await command(origin, 'mixed', 'mixed', { topic: 'not watched', call: 'publish' });
		};
		await publish();
		// No client is on the topic. The numbers are those of each publish.
		const seen = [];
		await until(async () => { seen.push(...(await command(watcher, 'seen', 'seen')).seen); return seen.length >= 10; }, 'relayed events');
		expect(seen.map(({ topic, event, data }) => [topic, event, data.marker])).toEqual([1, 2, 3, 1, 2, 3, 1, 2, 3, 9].map(marker => ['flags', 'update', marker]));
		expect((await command(watcher, 'seen', 'seen')).restarts).toBe(10);
		expect((await command(origin, 'seen', 'seen')).seen).toEqual([]);
		expect(output()).toContain('relay.watch.failed');

		await command(watcher, 'unwatch', 'unwatched');
		await publish();
		// Follows all of them on the same relay.
		expect((await command(watcher, 'join', 'joined', { topic: 'after' })).denial).toBeNull();
		await command(origin, 'publish', 'published', { topic: 'after', marker: 1, capability: 'relay.stateless.throw:1' });
		await until(() => updates(watcher, 'after').length === 1, 'the last publish');
		expect((await command(watcher, 'seen', 'seen')).seen).toEqual([]);
	}, 60000);
	for (const ring of [true, false]) it('keeps the order of mixed publish calls on the other worker over ' + (ring ? 'rings' : 'postMessage'), async () => {
		const { port } = await boot(ring);
		const origin = await connect(port);
		const receiver = await onWorker(port, id => id !== origin.thread);
		receiver.ws.send(JSON.stringify({ type: 'hello', caps: ['batch'] }));
		for (const call of ['publish', 'batch', 'relayCoalesced']) {
			const topic = 'mixed:' + call;
			const markers = () => receiver.frames.flatMap(({ value }) => value.events ?? [value]).filter(event => event.topic === topic && event.event === 'update').map(event => event.data.marker);
			expect((await command(receiver, 'join', 'joined', { topic })).denial).toBeNull();
			for (let i = 0; i < 5; i++) await command(origin, 'mixed', 'mixed', { topic, call });
			await until(() => markers().length === 15, call + ' updates');
			expect(markers(), call).toEqual([1, 2, 3, 1, 2, 3, 1, 2, 3, 1, 2, 3, 1, 2, 3]);
		}
	}, 60000);
	for (const ring of [true, false]) it('contains codec failures over ' + (ring ? 'rings' : 'postMessage'), async () => {
		const server = await boot(ring);
		const origin = await connect(server.port);
		const receiver = await onWorker(server.port, id => id !== origin.thread);
		const receiverThread = receiver.thread;
		for (const kind of ['stateless', 'stateful', 'baseline', 'shared']) for (const failure of ['throw', 'invalid', 'version']) {
			const topic = 'relay-failure:' + kind + ':' + failure;
			const capability = 'relay.' + kind + '.' + failure + ':1';
			// Fresh peers keep poisoning and codec state independent per scenario.
			const healthy = await onWorker(server.port, id => id === receiverThread);
			const broken = await onWorker(server.port, id => id === receiverThread);
			for (const [client, isHealthy] of [[origin, true], [healthy, true], [broken, false]]) {
				if (client !== origin) client.ws.send(JSON.stringify({ type: 'hello', caps: [capability] }));
				expect((await command(client, 'join', 'joined', { topic, healthy: isHealthy })).denial).toBeNull();
			}
			await command(origin, 'publish', 'published', { topic, capability, marker: 0, fault: false });
			for (const client of [healthy, broken]) await until(() => updates(client, topic).length === 1, 'binary warmup');
			for (const client of [healthy, broken]) expect(updates(client, topic)[0].binary).toBe(true);

			for (const value of [1, 2]) {
				await command(origin, 'publish', 'published', { topic, capability, marker: value, fault: true });
				for (const client of [origin, healthy, broken]) await until(() => updates(client, topic).some(frame => marker(frame) === value), 'post-failure delivery');
			}
			// The second frame is an ordered relay fence and proves worker survival.
			for (const client of [origin, healthy, broken]) {
				const frames = updates(client, topic);
				expect(frames.map(marker)).toEqual([0, 1, 2]);
				if (client === origin) expect(frames.every(frame => !frame.binary)).toBe(true);
				else if (client === healthy && kind === 'stateful') expect(frames.every(frame => frame.binary)).toBe(true);
				else expect(frames.map(frame => frame.binary)).toEqual([true, false, false]);
			}
			expect((await command(broken, 'whoami', 'whoami')).threadId).toBe(receiverThread);
			// A fresh connection can still use a valid encode after peers degraded.
			const fresh = await onWorker(server.port, id => id === receiverThread);
			fresh.ws.send(JSON.stringify({ type: 'hello', caps: [capability] }));
			await command(fresh, 'join', 'joined', { topic, healthy: true });
			await command(origin, 'publish', 'published', { topic, capability, marker: 3, fault: false });
			await until(() => updates(fresh, topic).some(frame => marker(frame) === 3), 'fresh connection binary');
			expect(updates(fresh, topic)[0].binary).toBe(true);
			// Only a per-connection stateful encode can leave codec state out of
			// step, so only that connection stays on JSON; every other failure
			// was this frame's alone and the next value is binary again.
			for (const client of [healthy, broken]) {
				await until(() => updates(client, topic).some(frame => marker(frame) === 3), 'next value after the failures');
				expect(updates(client, topic).at(-1).binary).toBe(!(client === broken && kind === 'stateful'));
			}
		}
		// One event per failed relayed frame, naming the codec and the failure
		// kind and counting the connections that received JSON instead; never
		// the codec error. A stateless or baseline codec fails on both faulty
		// frames; a stateful one only until its broken connection is poisoned.
		const diagnostics = server.output().split('\n')
			.filter(line => line.includes('"event":"relay.codec.failed"'))
			.map(line => JSON.parse(line.slice(line.indexOf('{'))).attributes);
		const expected = [];
		for (const kind of ['stateless', 'stateful', 'baseline', 'shared']) for (const failure of ['throw', 'invalid', 'version']) {
			const event = {
				errorId: 'ADAPTER-ERR-RELAY-CODEC-FAILED',
				failure: FAILURES[failure],
				capability: 'relay.' + kind + '.' + failure + ':1',
				topic: expect.objectContaining({ kind: 'topic', ref: expect.any(String) }),
				// A stateful codec fails only for the connection whose state is
				// unhealthy; the others fail for every capable subscriber at once.
				connections: kind === 'stateful' ? 1 : 2,
				// The second failing frame of a stateless or baseline codec falls
				// inside the first report's interval: counted, not logged.
				repeated: 0
			};
			expected.push(event);
		}
		expect(diagnostics).toEqual(expected);
		expect(server.output()).not.toContain('private payload must not be logged');
		expect(child.exitCode).toBeNull();
	}, 120000);
});

// The createTestServer mirror of the same containment, driven through its relay
// receive with the frame a publishing worker relays for a registered codec: the
// publisher never encoded, and this server's codec fails.
describeUWS('codec failure containment on the createTestServer relay receive', () => {
	const teardown = [];
	afterEach(async () => {
		for (const fn of teardown.splice(0).reverse()) {
			try { await fn(); } catch { /* already down */ }
		}
	});

	for (const failure of Object.keys(FAILURES)) it('delivers JSON when the codec fails with ' + FAILURES[failure], async () => {
		const { createTestServer } = await import('../src/testing.js');
		const { setOperationalEventSink } = await import('../src/runtime/diagnostic.js');
		const events = [];
		setOperationalEventSink((record) => { if (record.event === 'relay.codec.failed') events.push(record.attributes); });
		teardown.push(() => setOperationalEventSink(null));
		const capability = 'relay.sim.' + failure + ':1';
		const server = await createTestServer();
		teardown.push(() => server.close());
		const codec = {
			capability, schemaVersion: 1,
			encode(_event, data) {
				if (failure === 'version') codec.schemaVersion = data.fault ? 128 : 1;
				else if (data.fault) {
					if (failure === 'throw') throw new Error('private payload must not be logged');
					return { invalid: true };
				}
				return new Uint8Array([data.marker]);
			}
		};
		server.platform.registerWireCodec(codec);
		const client = new WebSocket(server.wsUrl);
		teardown.push(() => client.terminate());
		const frames = [];
		client.on('message', (data, binary) => frames.push({ binary, value: binary ? parseBinaryFrame(data) : JSON.parse(data.toString()) }));
		await once(client, 'open');
		client.send(JSON.stringify({ type: 'hello', caps: [capability] }));
		client.send(JSON.stringify({ type: 'subscribe', topic: 'room', ref: 1 }));
		await until(() => frames.some(frame => !frame.binary && frame.value.type === 'subscribed'), 'subscribed');
		const relayed = (data) => server.platform.__relayReceive({
			kind: 'publish', topic: 'room', envelope: JSON.stringify({ topic: 'room', event: 'update', data }),
			seq: null, compress: false, capability, event: 'update', data
		});
		const updates = () => frames.filter(frame => frame.binary || frame.value.event === 'update');
		relayed({ marker: 0, fault: false });
		await until(() => updates().length === 1, 'binary warmup');
		expect(updates()[0].binary).toBe(true);
		expect(() => relayed({ marker: 1, fault: true })).not.toThrow();
		relayed({ marker: 2, fault: true });
		await until(() => updates().length === 3, 'contained delivery');
		expect(updates().slice(1).map(frame => [frame.binary, frame.value.data?.marker])).toEqual([[false, 1], [false, 2]]);
		// A stateless codec keeps no state to fall out of step, so the next good
		// value is binary again; the second failure of the same codec and kind
		// falls inside the first report's interval and is only counted.
		expect(events).toEqual([expect.objectContaining({
			errorId: 'ADAPTER-ERR-RELAY-CODEC-FAILED',
			failure: FAILURES[failure],
			capability,
			connections: 1,
			repeated: 0
		})]);
		relayed({ marker: 3, fault: false });
		await until(() => updates().length === 4, 'binary after the failures');
		expect(updates()[3].binary).toBe(true);
	});
});
