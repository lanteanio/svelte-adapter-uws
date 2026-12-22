import { isMainThread, parentPort, threadId } from 'node:worker_threads';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

let modules;
let reports = 0;
let lastReportAt = -Infinity;
let originalPost;
let observedPost;
const births = new Map();
const wire = { capability: 'relay.generation:1', schemaVersion: 1, encode: (_, data) => Uint8Array.of(data.marker) };

function builtModules() {
	if (!modules) {
		const root = dirname(process.argv[1]);
		const stateUrl = pathToFileURL(join(root, 'handler', 'state.js')).href;
		const relayUrl = pathToFileURL(join(root, 'handler', 'relay.js')).href;
		const runtimeUrl = pathToFileURL(join(root, 'runtime.js')).href;
		modules = Promise.all([import(/* @vite-ignore */ stateUrl), import(/* @vite-ignore */ runtimeUrl), import(/* @vite-ignore */ relayUrl)])
			.then(([state, runtime, relay]) => ({ state, runtime, relay, stateUrl }));
	}
	return modules;
}

export async function init({ platform }) {
	platform.registerWireCodec(wire);
	if (isMainThread || !parentPort) throw new Error('The generation fixture requires a cluster worker');
	const { runtime } = await builtModules();
	originalPost = parentPort.postMessage;
	observedPost = function (message, ...args) {
		if (message?.type === 'state-hash') {
			reports++;
			lastReportAt = runtime.processMonotonicNow();
		}
		return originalPost.call(this, message, ...args);
	};
	parentPort.postMessage = observedPost;
}

export function shutdown() {
	if (parentPort?.postMessage === observedPost) parentPort.postMessage = originalPost;
}

export function subscribe() { return true; }

function post(lane, frames) {
	if (lane === 'single') {
		for (const frame of frames) parentPort.postMessage({ type: 'publish', ...frame });
	} else if (lane === 'publish-batch') {
		parentPort.postMessage({ type: 'publish-batch', messages: frames });
	} else if (lane === 'publish-batched') {
		parentPort.postMessage({ type: 'publish-batched', compress: false, events: frames.map(frame => ({
			topic: frame.topic, env: frame.envelope, seq: frame.seq,
			origin: frame.origin, ord: frame.ord, birth: frame.birth, generation: frame.generation
		})) });
	} else throw new Error('Unknown primary relay lane');
}

export async function message(ws, { data, platform }) {
	const msg = JSON.parse(Buffer.from(data).toString());
	if (msg.type !== 'primary-generation') return;
	const reply = answer => platform.send(ws, 'probe', 'primary-generation', { nonce: msg.nonce, ...answer });
	try {
		const { state, runtime, relay, stateUrl } = await builtModules();
		const identity = { threadId, pid: process.pid, isMainThread, stateUrl };
		if (msg.command === 'identity') { reply({ ok: true, ...identity }); return; }
		if (msg.command === 'snapshot') {
			const stream = state.originStreams.get(msg.topic)?.get(msg.origin);
			reply({ ok: true, ...identity, tracking: state.streamTracking.enabled,
				attachedAt: state.relayAttach.at, now: runtime.processMonotonicNow(),
				reports, lastReportAt, graceMs: state.GAP_CONFIRM_MS, epoch: platform.topicEpoch(msg.topic),
				stream: stream ? { generation: stream.generation ?? null, birth: stream.birth,
					w: stream.w, hi: stream.hi, above: stream.above === null ? null : [...stream.above],
					holeSince: stream.holeSince } : null });
			return;
		}
		if (msg.command === 'capture') {
			state.resumeBuffers.set(msg.topic, new Set([{ ws: {}, frames: [], overflow: false }]));
			reply({ ok: true, ...identity });
			return;
		}
		if (msg.command === 'captured') {
			const [buffer] = state.resumeBuffers.get(msg.topic);
			state.resumeBuffers.delete(msg.topic);
			reply({ ok: true, ...identity, frames: buffer.frames.map(({ seq, epoch, envelope }) => [seq, epoch, JSON.parse(envelope).epoch]) });
			return;
		}
		if (msg.command === 'numbered') {
			const { topic } = msg;
			// Clustered publish refuses a worker-local sequence with relay enabled.
			// Start at the sender boundary with fixed, externally ordered entries.
			const tick = (marker, epoch) => {
				const seq = marker + 10;
				const env = JSON.stringify({ topic, event: 'tick', data: { marker }, seq, epoch });
				return { topic, env, seq, epoch };
			};
			const one = tick(1, 0);
			const two = tick(2, 4294967295);
			relay.batchRelay(topic, one.env, false, one.seq, undefined, undefined, undefined, true, one.epoch);
			relay.batchRelay(topic, two.env, false, two.seq, wire.capability, 'tick', { marker: 2 }, true, two.epoch);
			relay.relayBatched([tick(3, 101), tick(4, 102)], false);
			reply({ ok: true, ...identity });
			return;
		}
		if (msg.command === 'public') {
			if (msg.batch) platform.publishBatched([
				{ topic: msg.topic, event: 'tick', data: { marker: 'public-2' }, options: { seq: false } },
				{ topic: msg.topic, event: 'tick', data: { marker: 'public-3' }, options: { seq: false } }
			]);
			else platform.publish(msg.topic, 'tick', { marker: 'public-1' }, { seq: false });
			reply({ ok: true, ...identity });
			return;
		}
		if (msg.command !== 'post') throw new Error('Unknown generation probe command');
		if (msg.stage === 'seed') births.set(msg.topic, runtime.processMonotonicNow());
		const birth = births.get(msg.topic);
		if (!Number.isFinite(birth)) throw new Error('The source must seed this topic first');
		const entries = msg.stage === 'seed' ? [[42, 1, 101]]
			: msg.stage === 'replace' ? [[42, 3, 103], [43, 1, 104]]
			: msg.stage === 'finish' ? [[42, 99, 105], [43, 2, 106], [43, 3, 107]] : null;
		if (!entries) throw new Error('Unknown generation probe stage');
		const frames = entries.map(([generation, ord, seq]) => ({
			topic: msg.topic,
			envelope: JSON.stringify({ topic: msg.topic, event: 'tick', data: { generation, ord, stage: msg.stage }, seq }),
			compress: false, seq, origin: threadId, ord, birth, generation
		}));
		post(msg.lane, frames);
		reply({ ok: true, ...identity, birth });
	} catch (error) { reply({ ok: false, error: String(error?.message || error) }); }
}
