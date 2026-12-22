// Committed worker-relay admission across every publish and relay lane.
//
// Proves:
// 1. Unit contract for readCommitHook, reportBatchCommits, settleBatchCommits.
// 2. Real Node worker_threads Worker executing the REAL built production
//    runtime (platform.js, relay.js, egress-budget.js, delivery-authorization)
//    with a real parentPort capturing every relayed frame:
//    - publish, batch, publishBatched (fast + slow), publishWire (JSON fast,
//      stateless, stateful, shared cohort), publishWireBatch (stateless +
//      stateful), and relayCoalesced.
//    - Distinguishes committed (0 subscribers, local-only, worker-relayed)
//      from egress-refused and from CLUSTER_RELAY_MAX_FRAME_KB relay refusal
//      (relayed: false even when local commit succeeded).
//    - Preserves exact issue ordering under deliveryAuthorization.deciding
//      reentrancy across all 6 lanes, skipping refused deferred ops.
//    - External bus echo-suppression end-to-end simulation: relays ONLY from
//      onCommit, stamps processId echo-suppression ONLY when relayed === true,
//      NEVER relays egress-refused publishes to remote processes.
// 3. Parity across createTestServer (src/testing.js) and Vite dev (src/vite.js)
//    including live client wire frames via in-memory Duplex upgrade.

import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readCommitHook, reportBatchCommits, settleBatchCommits } from '../src/runtime/utils/epoch.js';
import { createRelayRingBuffer, RingWriter, decodeRelayFrame } from '../src/runtime/relay-ring.js';
import { createRelayOrdinalStreams } from '../src/runtime/utils/relay-streams.js';
import { streamTracking } from '../src/runtime/handler/state.js';
import {
	setRelayRingWriter,
	setRelayFrameCeiling,
	relayBatched,
	batchRelay
} from '../src/runtime/handler/relay.js';
import { buildFixtureOnce } from './helpers/fixture-build.js';
import { variantOut } from './fixture/variants.js';
import { hasUWS } from './helpers/real-runtime.js';
import { createScheduler } from '../src/runtime/sim-core.js';
import { createInMemoryApp, createInMemoryUwsHelpers } from '../src/runtime/sim-inmemory.js';
import { bootViteDev } from './helpers/vite-dev.js';
import { connectInMemoryViteClient } from './helpers/in-memory-vite-client.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

describe('commit hook helpers', () => {
	it('validates onCommit across method names', () => {
		expect(readCommitHook(undefined, 'publish')).toBeUndefined();
		expect(readCommitHook(null, 'publish')).toBeUndefined();
		expect(readCommitHook({}, 'publish')).toBeUndefined();
		expect(readCommitHook({ onCommit: undefined }, 'publish')).toBeUndefined();
		const commits = [];
		readCommitHook({ onCommit: (commit) => { commits.push(commit); } }, 'publish')({ relayed: true, seq: 4 });
		expect(commits).toEqual([{ relayed: true, seq: 4 }]);
		for (const bad of [null, true, false, 42, 'fn', {}, []]) {
			expect(() => readCommitHook({ onCommit: bad }, 'relayCoalesced')).toThrow(TypeError);
			expect(() => readCommitHook({ onCommit: bad }, 'relayCoalesced')).toThrow('relayCoalesced options.onCommit must be a function');
		}
	});

	it('propagates boolean and per-entry relayed flags through batch commit reporters', () => {
		const seen = [];
		reportBatchCommits((entry) => seen.push(entry), 3, ['a', 'b', 'c'], [1, 2, 3], true);
		expect(seen).toEqual([
			{ index: 0, data: 'a', seq: 1, relayed: true },
			{ index: 1, data: 'b', seq: 2, relayed: true },
			{ index: 2, data: 'c', seq: 3, relayed: true }
		]);

		const mixed = [];
		reportBatchCommits((entry) => mixed.push(entry), 3, ['x', 'y', 'z'], null, [true, false, true]);
		expect(mixed).toEqual([
			{ index: 0, data: 'x', seq: undefined, relayed: true },
			{ index: 1, data: 'y', seq: undefined, relayed: false },
			{ index: 2, data: 'z', seq: undefined, relayed: true }
		]);

		const settled = [];
		expect(() => settleBatchCommits((entry) => settled.push(entry), 2, ['p', 'q'], [5, 6], false, null, [true, false])).not.toThrow();
		expect(settled).toEqual([
			{ index: 0, data: 'p', seq: 5, relayed: true },
			{ index: 1, data: 'q', seq: 6, relayed: false }
		]);
	});

	it('reports canWrite() accurately on RingWriter and reflects ring refusal/overflow/maxFrameBytes in relay admission', async () => {
		let clockMs = 1000;
		const sab = createRelayRingBuffer(1024);
		const writer = new RingWriter(sab, {
			maxPendingBytes: 128,
			maxPendingAgeMs: 50,
			now: () => clockMs
		});
		expect(writer.canWrite()).toBe(true);

		// Spill past the 1024-byte ring so pendingBytes > maxPendingBytes (128).
		expect(writer.write(new Uint8Array(1300))).toBe(true);
		expect(writer.pendingBytes).toBeGreaterThan(128);
		expect(writer.canWrite()).toBe(false);

		// Age ceiling check on a fresh writer whose backlog fits maxPendingBytes.
		const sabAge = createRelayRingBuffer(1024);
		const ageWriter = new RingWriter(sabAge, {
			maxPendingBytes: 4096,
			maxPendingAgeMs: 50,
			now: () => clockMs
		});
		expect(ageWriter.write(new Uint8Array(1100))).toBe(true);
		expect(ageWriter.canWrite()).toBe(true);
		clockMs += 51;
		expect(ageWriter.canWrite()).toBe(false);

		// A closed writer reports canWrite() === false and rejects relayBatched.
		const sabClosed = createRelayRingBuffer(1024);
		const closedWriter = new RingWriter(sabClosed);
		expect(closedWriter.canWrite()).toBe(true);
		closedWriter.close();
		expect(closedWriter.canWrite()).toBe(false);

		const refusals = [];
		setRelayFrameCeiling(Infinity, (...args) => refusals.push(args));
		try {
			// A closed writer refuses a wire-level batch.
			setRelayRingWriter(closedWriter);
			expect(relayBatched([{ topic: 'room', env: '{"topic":"room","event":"e","data":1}', seq: null }], false)).toBe(false);

			// Stub ring writer whose write() rejects must not trigger notify() on flushRelayBatch.
			let notifyCount = 0;
			setRelayRingWriter({
				write: () => false,
				notify: () => { notifyCount++; }
			});
			expect(relayBatched([{ topic: 'room', env: '{"topic":"room","event":"e","data":1}', seq: null }], false)).toBe(false);
			batchRelay('room', '{"topic":"room","event":"e","data":1}', false, null, undefined, undefined, undefined);
			await new Promise((resolve) => setTimeout(resolve, 10));
			expect(notifyCount).toBe(0);

			// Batched JSON wrapper overflowing RingReader.maxFrameBytes (4 * maxRelayEnvelopeBytes):
			// sum of env bytes fits maxRelayEnvelopeBytes (128), yet 20 tiny events expand into > 512 JSON frame bytes!
			let writtenFrames = 0;
			setRelayRingWriter({
				write: () => { writtenFrames++; return true; },
				notify: () => { notifyCount++; }
			});
			setRelayFrameCeiling(128, (...args) => refusals.push(args));
			const manySmall = Array.from({ length: 20 }, () => ({ topic: 'r'.repeat(20), env: 'a', seq: 1 }));
			expect(relayBatched(manySmall, false)).toBe(false);
			expect(writtenFrames).toBe(0);
			expect(refusals.length).toBe(1);
			expect(refusals[0][0]).toBe('batched');
			expect(refusals[0][3]).toBe(128 * 4);
		} finally {
			setRelayRingWriter(null);
			setRelayFrameCeiling(Infinity, null);
		}
	});

	it('projects evictions after exhausting the live key iterator', () => {
		const committed = createRelayOrdinalStreams(2, () => 1);
		const sequential = createRelayOrdinalStreams(2, () => 1);
		for (const topic of ['a', 'b']) {
			committed.next(topic);
			sequential.next(topic);
		}
		const topics = ['a', 'c', 'd', 'a', 'e', 'b', 'e'];
		const batch = committed.beginBatch(topics);
		expect(batch.entries).toEqual(topics.map((topic) => {
			const { ord, birth, generation } = sequential.next(topic);
			return { ord, birth, generation };
		}));
		batch.commit();
		for (const topic of ['e', 'b', 'c', 'e']) expect(committed.next(topic)).toEqual(sequential.next(topic));
	});

	it('preserves strict outbound ordinal contiguity when relayBatched refuses via maxFrameBytes, closed ring, or ring write rejection', async () => {
		// Unit verification of createRelayOrdinalStreams.beginBatch() including repeated topics and eviction at capacity.
		let tick = 100;
		const streams = createRelayOrdinalStreams(2, () => ++tick);
		expect(streams.next('a')).toMatchObject({ ord: 1, generation: 1 });
		const refusedBatch = streams.beginBatch(['b', 'c', 'a', 'a']);
		expect(refusedBatch.entries.map((e) => e.ord)).toEqual([1, 1, 1, 2]);
		// Not committed: live map still holds only 'a' at ord 1, gen 1!
		expect(streams.size()).toBe(1);
		expect(streams.next('a')).toMatchObject({ ord: 2, generation: 1 });
		// Committed batch with repeated topics + eviction advances strictly in sync.
		const admittedBatch = streams.beginBatch(['a', 'b', 'c', 'c']);
		admittedBatch.commit();
		expect(streams.size()).toBe(2);
		expect(streams.next('c')).toMatchObject({ ord: 3, generation: admittedBatch.entries[2].generation });

		// End-to-end through relayBatched + batchRelay with streamTracking enabled!
		const prevTracking = streamTracking.enabled;
		streamTracking.enabled = true;
		const capturedFrames = [];
		const refusals = [];
		try {
			// Toggle writer admission independently of the already encoded frame.
			let allowWrite = true;
			let isClosed = false;
			const stubWriter = {
				get closed() { return isClosed; },
				write(frame) {
					if (!allowWrite) return false;
					capturedFrames.push(decodeRelayFrame(frame));
					return true;
				},
				notify() {}
			};
			setRelayRingWriter(stubWriter);
			setRelayFrameCeiling(Infinity, null);

			// 1. Seed topic 'ord-dup' with one admitted batch (ord 1, 2).
			expect(relayBatched([
				{ topic: 'ord-dup', env: '{"t":1}', seq: 1 },
				{ topic: 'ord-dup', env: '{"t":2}', seq: 2 }
			], false)).toBe(true);
			expect(capturedFrames.at(-1).events.map((e) => e.ord)).toEqual([1, 2]);
			const origGen = capturedFrames.at(-1).events[0].generation;

			// 2. Refuse a batch with duplicate 'ord-dup' entries via maxRelayEnvelopeBytes * 4!
			setRelayFrameCeiling(128, (...args) => refusals.push(args));
			const oversized = Array.from({ length: 12 }, (_, idx) => ({
				topic: idx % 2 === 0 ? 'ord-dup' : 'ord-new-' + idx,
				env: 'x',
				seq: idx + 1
			}));
			expect(relayBatched(oversized, false)).toBe(false);
			expect(refusals.length).toBe(1);
			setRelayFrameCeiling(Infinity, null);

			// 3. Refuse via ringWriter.closed === true -> zero ordinal burn!
			isClosed = true;
			expect(relayBatched([{ topic: 'ord-dup', env: '{"t":3}', seq: 3 }], false)).toBe(false);
			isClosed = false;

			// 4. Refuse via ringWriter.write(frame) returning false -> zero ordinal burn!
			allowWrite = false;
			expect(relayBatched([{ topic: 'ord-dup', env: '{"t":3}', seq: 3 }], false)).toBe(false);
			allowWrite = true;

			// 5. Next admitted publish on 'ord-dup' MUST carry ord: 3 (strictly contiguous, same generation)!
			expect(relayBatched([{ topic: 'ord-dup', env: '{"t":3}', seq: 3 }], false)).toBe(true);
			expect(capturedFrames.at(-1).events[0].ord).toBe(3);
			expect(capturedFrames.at(-1).events[0].generation).toBe(origGen);

			// 6. And a single batchRelay on 'ord-dup' MUST carry ord: 4!
			batchRelay('ord-dup', '{"t":4}', false, 4, undefined, undefined, undefined);
			await new Promise((r) => setTimeout(r, 15));
			expect(capturedFrames.at(-1).ord).toBe(4);
			expect(capturedFrames.at(-1).generation).toBe(origGen);
		} finally {
			streamTracking.enabled = prevTracking;
			setRelayRingWriter(null);
			setRelayFrameCeiling(Infinity, null);
		}
	});
});

(hasUWS ? describe : describe.skip)('committed worker-relay admission on built production runtime', () => {
	let builtDir;
	beforeAll(() => {
		if (!buildFixtureOnce('default')) throw new Error('production fixture failed to build');
		builtDir = path.join(ROOT, 'test/fixture', variantOut('default'));
	}, 120_000);

	/**
	 * Run a scenario inside a real Node worker_threads Worker with parentPort
	 * active, importing the real built production handler modules.
	 * Captures every relay message the worker posts to parentPort.
	 */
	function runInProductionWorker(scenarioBody, workerDataExtra = {}) {
		const configUrl = pathToFileURL(path.join(builtDir, 'handler/config.js')).href;
		const platformUrl = pathToFileURL(path.join(builtDir, 'handler/platform.js')).href;
		const stateUrl = pathToFileURL(path.join(builtDir, 'handler/state.js')).href;
		const egressUrl = pathToFileURL(path.join(builtDir, 'handler/egress-budget.js')).href;
		const relayUrl = pathToFileURL(path.join(builtDir, 'handler/relay.js')).href;
		const ringUrl = pathToFileURL(path.join(builtDir, 'relay-ring.js')).href;
		const utilsUrl = pathToFileURL(path.join(builtDir, 'utils.js')).href;

		const workerCode = `
			import { parentPort, workerData } from 'node:worker_threads';
			import { app } from ${JSON.stringify(configUrl)};
			import { platform } from ${JSON.stringify(platformUrl)};
			import * as state from ${JSON.stringify(stateUrl)};
			import { configureEgress } from ${JSON.stringify(egressUrl)};
			import { setRelayFrameCeiling, setRelayRingWriter } from ${JSON.stringify(relayUrl)};
			import { RingWriter, RingReader, decodeRelayFrame } from ${JSON.stringify(ringUrl)};
			import { WS_SUBSCRIPTIONS, WS_CAPS, WS_TOPIC_IDS, WS_PLATFORM } from ${JSON.stringify(utilsUrl)};
			app.ws('/__worker-test', {});

			function makeSocket(topics = [], caps = []) {
				const ud = {
					[WS_SUBSCRIPTIONS]: new Set(topics),
					[WS_CAPS]: new Set(caps),
					[WS_TOPIC_IDS]: { byName: new Map(topics.map((t, idx) => [t, idx + 1])), next: topics.length + 1 },
					[WS_PLATFORM]: platform
				};
				const sent = [];
				const ws = {
					sent,
					getUserData() { return ud; },
					send(payload, binary) { sent.push({ payload: binary ? Array.from(payload) : payload, binary: !!binary }); return 1; },
					getBufferedAmount() { return 0; },
					cork(fn) { fn(); },
					subscribe(topic) { ud[WS_SUBSCRIPTIONS].add(topic); return true; },
					unsubscribe(topic) { ud[WS_SUBSCRIPTIONS].delete(topic); return true; },
					close() {},
					end() {}
				};
				return ws;
			}

			const flushTick = () => new Promise((resolve) => setTimeout(resolve, 25));
			const run = async () => {
				${scenarioBody}
			};
			run().then(
				(result) => setTimeout(() => { parentPort.postMessage({ __done: true, result }); process.exit(0); }, 30),
				(err) => { parentPort.postMessage({ __done: true, error: { name: err?.name || 'Error', message: err?.message || String(err) } }); process.exit(0); }
			);
		`;

		return new Promise((resolve, reject) => {
			const relayMessages = [];
			let settled = false;
			let doneMsg = null;
			const worker = new Worker(workerCode, {
				eval: true,
				workerData: { totalWorkers: 2, ioWorkers: 2, processId: 'proc-origin', ...workerDataExtra }
			});
			const finish = () => {
				if (settled) return;
				settled = true;
				if (!doneMsg) reject(new Error('worker exited before reporting result'));
				else if (doneMsg.error) reject(Object.assign(new Error(doneMsg.error.message), { name: doneMsg.error.name }));
				else resolve({ result: doneMsg.result, relayMessages });
			};
			worker.on('message', (msg) => {
				if (msg && msg.__done) {
					doneMsg = msg;
					return;
				}
				relayMessages.push(msg);
			});
			worker.on('error', (err) => {
				if (settled) return;
				settled = true;
				reject(err);
			});
			worker.on('exit', finish);
		});
	}

	async function readSiblingRing(sab) {
		const { result: received } = await runInProductionWorker(`
			const messages = [];
			const reader = new RingReader(workerData.sab, (frame) => messages.push(decodeRelayFrame(frame)));
			reader.start();
			reader.close();
			return messages;
		`, { sab });
		return received;
	}

	it('reports the ring write and lets a separate worker receive the committed frames in order', async () => {
		const sab = createRelayRingBuffer(4096);
		const { result, relayMessages } = await runInProductionWorker(`
			const writer = new RingWriter(workerData.sab);
			setRelayRingWriter(writer);
			const commits = [];
			platform.publish('ring:plain', 'ev', 1, { seq: false });
			platform.relayCoalesced('ring:coalesced', 'ev', 2, '', { onCommit: (outcome) => commits.push(outcome.relayed) });
			const wire = { capability: 'ring-test:1', schemaVersion: 1, encode: () => Uint8Array.of(1) };
			platform.publishWire('ring:wire', 'ev', 3, wire, { seq: false, onCommit: (outcome) => commits.push(outcome.relayed) });
			platform.publishWireBatch('ring:wire-batch', 'ev', [{ data: 4 }, { data: 5 }], wire, { seq: false, onCommit: (outcome) => commits.push(outcome.relayed) });
			platform.publishBatched([{ topic: 'ring:batch', event: 'ev', data: 6, options: { seq: false } }], { onCommit: (outcome) => commits.push(outcome.relayed) });
			return commits;
		`, { sab });
		const received = await readSiblingRing(sab);
		expect(result).toEqual([true, true, true, true, true]);
		expect(relayMessages).toEqual([]);
		expect(received.map((frame) => frame.topic ?? frame.events[0].topic)).toEqual([
			'ring:plain', 'ring:coalesced', 'ring:wire', 'ring:wire-batch', 'ring:wire-batch', 'ring:batch'
		]);
	});

	it.each(['closed', 'bytes', 'age'])('reports ring refusal (%s) with no frame received on a sibling worker', async (mode) => {
		const sab = createRelayRingBuffer(1024);
		const { result, relayMessages } = await runInProductionWorker(`
			let time = 0;
			const writer = new RingWriter(workerData.sab, {
				maxPendingBytes: workerData.mode === 'bytes' ? 100 : 4096,
				maxPendingAgeMs: 50,
				now: () => time,
				setTimer: () => null,
				clearTimer: () => {}
			});
			setRelayRingWriter(writer);
			const commits = [];
			if (workerData.mode === 'closed') writer.close();
			else {
				platform.publish('ring:spill', 'ev', 'x'.repeat(1500), { seq: false, onCommit: (outcome) => commits.push(outcome.relayed) });
				if (workerData.mode === 'age') time = 50;
			}
			platform.relayCoalesced('ring:must-fallback', 'ev', 1, '', { onCommit: (outcome) => commits.push(outcome.relayed) });
			return commits;
		`, { sab, mode });
		const received = await readSiblingRing(sab);
		expect(result).toEqual(mode === 'closed' ? [false] : [true, false]);
		expect(relayMessages).toEqual([]);
		expect(received).toEqual([]);
	});

	it('distinguishes committed worker-relayed, local-only (0 subs), egress-refused, and relay-ceiling-refused publish', async () => {
		const { result, relayMessages } = await runInProductionWorker(`
			configureEgress({ windowMs: 60000, topic: { messages: 2 } }, null);
			const log = [];

			// 1. Committed with 0 local subscribers, worker relay ON -> relayed: true.
			const r1 = platform.publish('room-a', 'ev', { n: 1 }, {
				seq: false,
				onCommit: (c) => log.push({ step: 'relayed', ...c })
			});

			// 2. Committed with 0 local subscribers, relay: false -> returns false,
			//    yet onCommit fires synchronously with relayed: false and explicit seq!
			const r2 = platform.publish('room-a', 'ev', { n: 2 }, {
				seq: 41,
				relay: false,
				onCommit: (c) => log.push({ step: 'local-only', ...c })
			});

			// 3. Third publish on room-a crosses the 2-message egress ceiling ->
			//    returns false AND onCommit NEVER fires AND nothing relays.
			const r3 = platform.publish('room-a', 'ev', { n: 3 }, {
				seq: false,
				onCommit: (c) => log.push({ step: 'egress-refused', ...c })
			});

			// 4. Relay frame ceiling refusal: publish commits locally, yet native
			//    relay refuses the oversized envelope -> onCommit reports relayed: false.
			//    Flush pending batchRelay tick before setting/restoring ceiling so
			//    flushRelay observes the configured ceiling (as in production).
			await flushTick();
			setRelayFrameCeiling(48);
			const r4 = platform.publish('room-big', 'ev', { text: 'x'.repeat(200) }, {
				seq: false,
				onCommit: (c) => log.push({ step: 'ceiling-refused', ...c })
			});
			await flushTick();
			setRelayFrameCeiling(Infinity);

			return { r1, r2, r3, r4, log };
		`);

		expect(result.r1).toBe(true);
		expect(result.r2).toBe(false);
		expect(result.r3).toBe(false);
		expect(result.log).toEqual([
			{ step: 'relayed', relayed: true, seq: null },
			{ step: 'local-only', relayed: false, seq: 41 },
			{ step: 'ceiling-refused', relayed: false, seq: null }
		]);

		// Only publish #1 should have crossed parentPort!
		const published = relayMessages.flatMap((m) => (m.type === 'publish-batch' ? m.messages : m.type === 'publish' ? [m] : []));
		expect(published).toHaveLength(1);
		expect(published[0].topic).toBe('room-a');
		expect(JSON.parse(published[0].envelope).data).toEqual({ n: 1 });
	});

	it('covers batch, publishBatched (fast + slow + coalesce + ceiling), publishWire (all codecs), publishWireBatch, and relayCoalesced', async () => {
		const { result, relayMessages } = await runInProductionWorker(`
			configureEgress({ windowMs: 60000, topic: { messages: 2 } }, null);
			const out = {
				batchPer: [],
				batchCall: [],
				pbFastPer: [],
				pbFastCall: [],
				pbRefused: [],
				pbCeilingCall: [],
				pbSlowCall: [],
				wireCommits: [],
				wireBatchStateless: [],
				wireBatchStateful: [],
				wireBatchCeiling: [],
				coalescedCommits: []
			};

			// --- batch(): mixed committed + egress-refused + relay:false ---
			platform.publish('b-full', 'seed', 1, { seq: false });
			platform.publish('b-full', 'seed', 2, { seq: false });
			const batchRes = platform.batch([
				{ topic: 'b-open', event: 'e', data: { id: 1 }, options: { seq: false, onCommit: (c) => out.batchPer.push({ id: 1, ...c }) } },
				{ topic: 'b-full', event: 'e', data: { id: 2 }, options: { seq: false, onCommit: (c) => out.batchPer.push({ id: 2, ...c }) } },
				{ topic: 'b-open', event: 'e', data: { id: 3 }, options: { seq: 9, relay: false, onCommit: (c) => out.batchPer.push({ id: 3, ...c }) } }
			], { onCommit: (c) => out.batchCall.push(c) });

			// --- publishBatched() fast path (same topic, 0 subs -> all-see-all) + coalesceKey ---
			platform.publishBatched([
				{ topic: 'pb-fast', event: 'm', data: { v: 1 }, coalesceKey: 'k1', options: { seq: false, onCommit: (c) => out.pbFastPer.push({ v: 1, ...c }) } },
				{ topic: 'pb-fast', event: 'm', data: { v: 2 }, coalesceKey: 'k1', options: { seq: false, onCommit: (c) => out.pbFastPer.push({ v: 2, ...c }) } },
				{ topic: 'pb-fast', event: 'm', data: { v: 3 }, options: { seq: 15, relay: false, onCommit: (c) => out.pbFastPer.push({ v: 3, ...c }) } }
			], { onCommit: (c) => out.pbFastCall.push(c) });

			// --- publishBatched() egress refused (topic already at 2/2) ---
			platform.publishBatched([
				{ topic: 'pb-fast', event: 'm', data: { v: 99 }, options: { seq: false, onCommit: (c) => out.pbRefused.push(c) } }
			], { onCommit: (c) => out.pbRefused.push(c) });

			// --- publishBatched() relay frame ceiling refusal ---
			setRelayFrameCeiling(32);
			platform.publishBatched([
				{ topic: 'pb-ceil', event: 'm', data: { big: 'z'.repeat(120) }, options: { seq: false } }
			], { onCommit: (c) => out.pbCeilingCall.push(c) });
			setRelayFrameCeiling(Infinity);

			// --- publishBatched() slow path (caps-less partial subscriber forces slow per-event path) ---
			const wsPartial = makeSocket(['pb-slow-1'], []);
			state.wsConnections.add(wsPartial);
			platform.publishBatched([
				{ topic: 'pb-slow-1', event: 'e', data: 'a', options: { seq: false } },
				{ topic: 'pb-slow-2', event: 'e', data: 'b', options: { seq: 3, relay: false } }
			], { onCommit: (c) => out.pbSlowCall.push(c) });
			state.wsConnections.delete(wsPartial);

			// --- publishWire(): JSON fast path, stateless binary, stateful binary, shared cohort ---
			const statelessCodec = { capability: 'test.stateless:1', schemaVersion: 1, encode() { return Uint8Array.of(1, 2); } };
			const statefulCodec = { capability: 'test.stateful:1', schemaVersion: 1, state: () => ({}), encode() { return Uint8Array.of(3, 4); } };
			const sharedCodec = { capability: 'test.shared:1', schemaVersion: 1, shared: true, encode() { return Uint8Array.of(5, 6); } };

			// JSON fast path (no capable subscribers)
			platform.publishWire('w-json', 'ev', { ok: 1 }, statelessCodec, { seq: false, onCommit: (c) => out.wireCommits.push({ kind: 'json', ...c }) });

			// Stateless binary subscriber
			const wsBin = makeSocket(['w-stateless', 'w-stateful', 'w-shared', 'wb-stateless', 'wb-stateful'], [statelessCodec.capability, statefulCodec.capability, sharedCodec.capability]);
			state.wsConnections.add(wsBin);
			state.capCounts.adjust(null, wsBin.getUserData()[WS_CAPS]);

			platform.publishWire('w-stateless', 'ev', { ok: 2 }, statelessCodec, { seq: false, onCommit: (c) => out.wireCommits.push({ kind: 'stateless', ...c }) });
			platform.publishWire('w-stateful', 'ev', { ok: 3 }, statefulCodec, { seq: 21, relay: false, onCommit: (c) => out.wireCommits.push({ kind: 'stateful-norelay', ...c }) });
			platform.publishWire('w-shared', 'ev', { ok: 4 }, sharedCodec, { seq: false, onCommit: (c) => out.wireCommits.push({ kind: 'shared', ...c }) });

			// Wire ceiling refusal
			await flushTick();
			setRelayFrameCeiling(32);
			platform.publishWire('w-stateless', 'ev', { big: 'w'.repeat(120) }, statelessCodec, { seq: false, onCommit: (c) => out.wireCommits.push({ kind: 'stateless-ceiling', ...c }) });
			await flushTick();
			setRelayFrameCeiling(Infinity);

			// --- publishWireBatch(): stateless + stateful + ceiling refusal ---
			platform.publishWireBatch('wb-stateless', 'ev', [{ data: { i: 1 } }, { data: { i: 2 } }], statelessCodec, {
				seq: false,
				onCommit: (c) => out.wireBatchStateless.push(c)
			});
			platform.publishWireBatch('wb-stateful', 'ev', [{ data: { i: 1 } }, { data: { i: 2 } }], statefulCodec, {
				seq: false,
				onCommit: (c) => out.wireBatchStateful.push(c)
			});
			await flushTick();
			setRelayFrameCeiling(32);
			platform.publishWireBatch('wb-ceil', 'ev', [{ data: { big: 'c'.repeat(120) } }], statefulCodec, {
				seq: false,
				onCommit: (c) => out.wireBatchCeiling.push(c)
			});
			await flushTick();
			setRelayFrameCeiling(Infinity);

			state.capCounts.adjust(wsBin.getUserData()[WS_CAPS], null);
			state.wsConnections.delete(wsBin);

			// --- relayCoalesced(): admitted vs ceiling-refused ---
			platform.relayCoalesced('rc-topic', 'ev', { ok: true }, 'k', {
				onCommit: (c) => out.coalescedCommits.push({ kind: 'ok', ...c })
			});
			await flushTick();
			setRelayFrameCeiling(24);
			platform.relayCoalesced('rc-topic', 'ev', { big: 'r'.repeat(120) }, 'k2', {
				onCommit: (c) => out.coalescedCommits.push({ kind: 'ceiling', ...c })
			});
			await flushTick();
			setRelayFrameCeiling(Infinity);

			await flushTick();
			return { batchRes, out };
		`);

		// batch()
		expect(result.batchRes).toEqual([true, false, false]);
		expect(result.out.batchPer).toEqual([
			{ id: 1, relayed: true, seq: null },
			{ id: 3, relayed: false, seq: 9 }
		]);
		expect(result.out.batchCall).toEqual([
			{ index: 0, topic: 'b-open', event: 'e', data: { id: 1 }, relayed: true, seq: null },
			{ index: 2, topic: 'b-open', event: 'e', data: { id: 3 }, relayed: false, seq: 9 }
		]);

		// publishBatched() fast path with coalesceKey collapse
		expect(result.out.pbFastPer).toEqual([
			{ v: 2, relayed: true, seq: null },
			{ v: 3, relayed: false, seq: 15 }
		]);
		expect(result.out.pbFastCall).toEqual([
			{ index: 0, topic: 'pb-fast', event: 'm', data: { v: 2 }, relayed: true, seq: null },
			{ index: 1, topic: 'pb-fast', event: 'm', data: { v: 3 }, relayed: false, seq: 15 }
		]);
		expect(result.out.pbRefused).toEqual([]);
		expect(result.out.pbCeilingCall).toEqual([
			{ index: 0, topic: 'pb-ceil', event: 'm', data: { big: 'z'.repeat(120) }, relayed: false, seq: null }
		]);
		expect(result.out.pbSlowCall).toEqual([
			{ index: 0, topic: 'pb-slow-1', event: 'e', data: 'a', relayed: true, seq: null },
			{ index: 1, topic: 'pb-slow-2', event: 'e', data: 'b', relayed: false, seq: 3 }
		]);

		// publishWire() across all 4 branches
		expect(result.out.wireCommits).toEqual([
			{ kind: 'json', relayed: true, seq: null },
			{ kind: 'stateless', relayed: true, seq: null },
			{ kind: 'stateful-norelay', relayed: false, seq: 21 },
			{ kind: 'shared', relayed: true, seq: null },
			{ kind: 'stateless-ceiling', relayed: false, seq: null }
		]);

		// publishWireBatch()
		expect(result.out.wireBatchStateless).toEqual([
			{ index: 0, data: { i: 1 }, seq: undefined, relayed: true },
			{ index: 1, data: { i: 2 }, seq: undefined, relayed: true }
		]);
		expect(result.out.wireBatchStateful).toEqual([
			{ index: 0, data: { i: 1 }, seq: undefined, relayed: true },
			{ index: 1, data: { i: 2 }, seq: undefined, relayed: true }
		]);
		expect(result.out.wireBatchCeiling).toEqual([
			{ index: 0, data: { big: 'c'.repeat(120) }, seq: undefined, relayed: false }
		]);

		// relayCoalesced()
		expect(result.out.coalescedCommits).toEqual([
			{ kind: 'ok', relayed: true },
			{ kind: 'ceiling', relayed: false }
		]);

		// Verify parentPort never received any ceiling-refused or egress-refused topic!
		const allTopics = [];
		for (const msg of relayMessages) {
			if (msg.type === 'publish-batch') {
				for (const item of msg.messages) allTopics.push(item.topic);
			} else if (msg.type === 'publish-batched') {
				for (const ev of msg.events) allTopics.push(ev.topic);
			} else if (msg.topic) {
				allTopics.push(msg.topic);
			}
		}
		expect(allTopics).not.toContain('pb-ceil');
		expect(allTopics).not.toContain('wb-ceil');
		expect(allTopics).not.toContain('w-stateful');
		expect(allTopics).toContain('b-open');
		expect(allTopics).toContain('pb-fast');
		expect(allTopics).toContain('rc-topic');
	});

	it('defers all 6 lanes in exact issue order under deliveryAuthorization.deciding and skips refused ops', async () => {
		const { result } = await runInProductionWorker(`
			configureEgress({ windowMs: 60000, topic: { messages: 1 } }, null);
			const events = [];
			const codec = { capability: 'test.defer:1', schemaVersion: 1, encode() { return null; } };
			const ws = makeSocket(['trigger'], []);
			state.wsConnections.add(ws);

			// Exhaust d-refused up front so the deferred publish on it is refused at drain time.
			platform.publish('d-refused', 'seed', 0, { seq: false });

			let ranNested = false;
			platform.authorizeDelivery(() => {
				if (!ranNested) {
					ranNested = true;
					events.push('policy:enter');
					platform.publish('d-pub', 'e', 1, { seq: false, onCommit: (c) => events.push('commit:pub:' + c.relayed) });
					platform.publish('d-refused', 'e', 2, { seq: false, onCommit: () => events.push('commit:refused:BUG') });
					platform.batch([
						{ topic: 'd-batch', event: 'e', data: 3, options: { seq: false } }
					], { onCommit: (c) => events.push('commit:batch:' + c.index + ':' + c.relayed) });
					platform.publishBatched([
						{ topic: 'd-pb', event: 'e', data: 4, options: { seq: false } }
					], { onCommit: (c) => events.push('commit:pb:' + c.index + ':' + c.relayed) });
					platform.publishWire('d-wire', 'e', 5, codec, { seq: false, onCommit: (c) => events.push('commit:wire:' + c.relayed) });
					platform.publishWireBatch('d-wb', 'e', [{ data: 6 }], codec, { seq: false, onCommit: (c) => events.push('commit:wb:' + c.index + ':' + c.relayed) });
					platform.relayCoalesced('d-rc', 'e', 7, 'k', { onCommit: (c) => events.push('commit:rc:' + c.relayed) });
					events.push('policy:exit');
				}
				return true;
			});

			platform.send(ws, 'trigger', 'go', {});
			state.wsConnections.delete(ws);
			await flushTick();
			return events;
		`);

		expect(result).toEqual([
			'policy:enter',
			'policy:exit',
			'commit:pub:true',
			'commit:batch:0:true',
			'commit:pb:0:true',
			'commit:wire:true',
			'commit:wb:0:true',
			'commit:rc:true'
		]);
	});

	it('lets an external bus stamp processId echo suppression iff native relay committed, and never leaks refused publishes', async () => {
		const { result } = await runInProductionWorker(`
			configureEgress({ windowMs: 60000, topic: { messages: 2 } }, null);

			// Simulated external Redis bus feeding:
			// - siblingWorker (same processId -> drops frames stamped with same processId)
			// - remoteProcess (different processId -> delivers all frames)
			const localProcessId = platform.processId;
			const busEnvelopes = [];
			const siblingReceived = [];
			const remoteReceived = [];

			function emitToExternalBus(topic, event, data, commit) {
				const envelope = {
					topic,
					event,
					data,
					seq: commit.seq ?? null,
					originProcessId: commit.relayed ? localProcessId : null
				};
				busEnvelopes.push(envelope);
				// Same-process sibling drops echoes ONLY when originProcessId matches
				// (meaning native worker relay already delivered it to this sibling).
				if (envelope.originProcessId !== localProcessId) siblingReceived.push(envelope);
				// Remote process always delivers.
				remoteReceived.push(envelope);
			}

			// 1. Normal publish: worker relay commits -> processId stamped -> sibling drops echo, remote gets it.
			platform.publish('chat', 'msg', { n: 1 }, {
				seq: false,
				onCommit: (c) => emitToExternalBus('chat', 'msg', { n: 1 }, c)
			});

			// 2. Oversized relay frame: worker relay refuses -> relayed: false -> originProcessId null ->
			//    BOTH sibling (via external bus fallback) and remote receive it!
			setRelayFrameCeiling(32);
			platform.publish('chat', 'msg', { n: 2, big: 'x'.repeat(80) }, {
				seq: false,
				onCommit: (c) => emitToExternalBus('chat', 'msg', { n: 2 }, c)
			});
			setRelayFrameCeiling(Infinity);

			// 3. Egress-refused publish (3rd message on chat with limit 2):
			//    onCommit NEVER fires -> NEVER reaches busEnvelopes, sibling, or remote!
			platform.publish('chat', 'msg', { n: 3 }, {
				seq: false,
				onCommit: (c) => emitToExternalBus('chat', 'msg', { n: 3 }, c)
			});

			await flushTick();
			return { localProcessId, busEnvelopes, siblingReceived, remoteReceived };
		`);

		expect(result.busEnvelopes).toHaveLength(2);
		expect(result.busEnvelopes[0]).toMatchObject({ data: { n: 1 }, originProcessId: result.localProcessId });
		expect(result.busEnvelopes[1]).toMatchObject({ data: { n: 2 }, originProcessId: null });
		expect(result.siblingReceived.map((e) => e.data.n)).toEqual([2]);
		expect(result.remoteReceived.map((e) => e.data.n)).toEqual([1, 2]);
	});

	it('throws TypeError for non-function onCommit on every lane, even for empty batches', async () => {
		const { result } = await runInProductionWorker(`
			const codec = { capability: 'test.err:1', schemaVersion: 1, encode() { return null; } };
			const bad = { onCommit: 'not-a-fn' };
			const calls = [
				['publish', () => platform.publish('t', 'e', 1, { seq: false, ...bad })],
				['batch-empty', () => platform.batch([], bad)],
				['batch-entry', () => platform.batch([{ topic: 't', event: 'e', data: 1, options: { seq: false, ...bad } }])],
				['publishBatched-empty', () => platform.publishBatched([], bad)],
				['publishBatched-entry', () => platform.publishBatched([{ topic: 't', event: 'e', data: 1, options: { seq: false, ...bad } }])],
				['publishWire', () => platform.publishWire('t', 'e', 1, codec, { seq: false, ...bad })],
				['publishWireBatch-empty', () => platform.publishWireBatch('t', 'e', [], codec, { seq: false, ...bad })],
				['relayCoalesced', () => platform.relayCoalesced('t', 'e', 1, 'k', bad)]
			];
			const errors = [];
			for (const [name, fn] of calls) {
				try { fn(); errors.push({ name, threw: false }); }
				catch (err) { errors.push({ name, threw: true, type: err.name, message: err.message }); }
			}
			return errors;
		`);

		for (const item of result) {
			expect(item.threw, item.name).toBe(true);
			expect(item.type, item.name).toBe('TypeError');
			expect(item.message, item.name).toContain('options.onCommit must be a function');
		}
	});

	it('isolates throwing per-entry onCommit in batch and publishBatched (fast + slow) and isolates stateless publishWireBatch from platform wrappers', async () => {
		const { result } = await runInProductionWorker(`
			const out = {
				batchCall: [],
				batchPer2: 0,
				batchErrName: null,
				batchErrCount: 0,
				pbFastCall: [],
				pbFastPer2: 0,
				pbFastErrMsg: null,
				pbSlowCall: [],
				pbSlowPer2: 0,
				pbSlowErrCount: 0,
				statelessCommits: [],
				wrapperSawStateless: 0
			};

			// 1. batch(): entry 0 per-entry throws AND call-level throws on entry 0 ->
			//    call-level STILL runs for entry 0, entry 1 STILL commits & runs both callbacks,
			//    and both errors surface in an AggregateError!
			try {
				platform.batch([
					{ topic: 'err-b1', event: 'e', data: 1, options: { seq: false, onCommit: () => { throw new Error('per-0'); } } },
					{ topic: 'err-b2', event: 'e', data: 2, options: { seq: false, onCommit: () => { out.batchPer2++; } } }
				], {
					onCommit: (c) => {
						out.batchCall.push(c.index);
						if (c.index === 0) throw new Error('call-0');
					}
				});
			} catch (err) {
				out.batchErrName = err.name;
				out.batchErrCount = err instanceof AggregateError ? err.errors.length : 1;
			}

			// 2. publishBatched() fast path: entry 0 per-entry throws ->
			//    call-level STILL sees 0 and 1, entry 1 per-entry STILL runs, single error rethrows unchanged.
			try {
				platform.publishBatched([
					{ topic: 'err-pb-fast', event: 'e', data: 1, options: { seq: false, onCommit: () => { throw new Error('pb-fast-per-0'); } } },
					{ topic: 'err-pb-fast', event: 'e', data: 2, options: { seq: false, onCommit: () => { out.pbFastPer2++; } } }
				], {
					onCommit: (c) => { out.pbFastCall.push(c.index); }
				});
			} catch (err) {
				out.pbFastErrMsg = err.message;
			}

			// 3. publishBatched() slow path (forced by caps-less partial subscriber):
			const wsPartial = makeSocket(['err-pb-s1'], []);
			state.wsConnections.add(wsPartial);
			try {
				platform.publishBatched([
					{ topic: 'err-pb-s1', event: 'e', data: 1, options: { seq: false, onCommit: () => { throw new Error('pb-slow-per-0'); } } },
					{ topic: 'err-pb-s2', event: 'e', data: 2, options: { seq: false, onCommit: () => { out.pbSlowPer2++; throw new Error('pb-slow-per-1'); } } }
				], {
					onCommit: (c) => { out.pbSlowCall.push(c.index); }
				});
			} catch (err) {
				out.pbSlowErrCount = err instanceof AggregateError ? err.errors.length : 1;
			}
			state.wsConnections.delete(wsPartial);

			// 4. Stateless publishWireBatch invokes builtinPublishWire directly so a
			//    wrapper replacing options.onCommit cannot clobber entryRelayed[i].
			const origPublishWire = platform.publishWire;
			const statelessCodec = { capability: 'iso.stateless:1', schemaVersion: 1, encode() { return Uint8Array.of(9); } };
			platform.publishWire = function wrapped(topic, event, data, wire, opts) {
				out.wrapperSawStateless++;
				return origPublishWire.call(platform, topic, event, data, wire, { ...(opts || {}), onCommit: undefined });
			};
			try {
				platform.publishWireBatch('iso-wb', 'e', [{ data: 1 }, { data: 2 }], statelessCodec, {
					seq: false,
					onCommit: (c) => out.statelessCommits.push(c)
				});
			} finally {
				platform.publishWire = origPublishWire;
			}

			await flushTick();
			return out;
		`);

		expect(result.batchCall).toEqual([0, 1]);
		expect(result.batchPer2).toBe(1);
		expect(result.batchErrName).toBe('AggregateError');
		expect(result.batchErrCount).toBe(2);

		expect(result.pbFastCall).toEqual([0, 1]);
		expect(result.pbFastPer2).toBe(1);
		expect(result.pbFastErrMsg).toBe('pb-fast-per-0');

		expect(result.pbSlowCall).toEqual([0, 1]);
		expect(result.pbSlowPer2).toBe(1);
		expect(result.pbSlowErrCount).toBe(2);

		expect(result.wrapperSawStateless).toBe(0);
		expect(result.statelessCommits).toEqual([
			{ index: 0, data: 1, seq: undefined, relayed: true },
			{ index: 1, data: 2, seq: undefined, relayed: true }
		]);
	});

	it('never re-intercepts external-bus wrappers installed on publish, batch, publishBatched, and publishWireBatch across internal delegation and deferred replay', async () => {
		const { result } = await runInProductionWorker(`
			const busLog = [];
			const wrapperCalls = { publish: 0, batch: 0, publishBatched: 0, publishWireBatch: 0 };

			function composeOnCommit(userHook, busHook) {
				return userHook === undefined
					? busHook
					: (c) => { userHook(c); busHook(c); };
			}

			const origPublish = platform.publish;
			const origBatch = platform.batch;
			const origPublishBatched = platform.publishBatched;
			const origPublishWireBatch = platform.publishWireBatch;

			platform.publish = function wrappedPublish(topic, event, data, options) {
				wrapperCalls.publish++;
				const opts = { ...(options || {}), onCommit: composeOnCommit(options?.onCommit, (c) => busLog.push({ lane: 'publish', topic, data, relayed: c.relayed })) };
				return origPublish.call(platform, topic, event, data, opts);
			};
			platform.batch = function wrappedBatch(messages, options) {
				wrapperCalls.batch++;
				const opts = { ...(options || {}), onCommit: composeOnCommit(options?.onCommit, (c) => busLog.push({ lane: 'batch', topic: c.topic, data: c.data, relayed: c.relayed })) };
				return origBatch.call(platform, messages, opts);
			};
			platform.publishBatched = function wrappedPublishBatched(messages, options) {
				wrapperCalls.publishBatched++;
				const opts = { ...(options || {}), onCommit: composeOnCommit(options?.onCommit, (c) => busLog.push({ lane: 'publishBatched', topic: c.topic, data: c.data, relayed: c.relayed })) };
				return origPublishBatched.call(platform, messages, opts);
			};
			platform.publishWireBatch = function wrappedPublishWireBatch(topic, event, entries, wire, options) {
				wrapperCalls.publishWireBatch++;
				const opts = { ...(options || {}), onCommit: composeOnCommit(options?.onCommit, (c) => busLog.push({ lane: 'publishWireBatch', topic, data: c.data, relayed: c.relayed })) };
				return origPublishWireBatch.call(platform, topic, event, entries, wire, opts);
			};

			const codec = { capability: 'ext.wrap:1', schemaVersion: 1, encode() { return null; } };
			// Partial subscriber forces publishBatched onto its slow path!
			const wsPartial = makeSocket(['w-slow-1', 'w-trig'], []);
			state.wsConnections.add(wsPartial);

			// 1. Direct batch() -> must NOT re-enter wrappedPublish!
			platform.batch([
				{ topic: 'w-b1', event: 'e', data: 'b1', options: { seq: false } },
				{ topic: 'w-b2', event: 'e', data: 'b2', options: { seq: false } }
			]);
			// 2. Direct slow-path publishBatched() -> must NOT re-enter wrappedPublish!
			platform.publishBatched([
				{ topic: 'w-slow-1', event: 'e', data: 's1', options: { seq: false } },
				{ topic: 'w-slow-2', event: 'e', data: 's2', options: { seq: false } }
			]);

			// 3. Deferred replay under authorizeDelivery across publish, batch, publishBatched, publishWireBatch ->
			//    each wrapper must run ONCE on outer entry, NEVER again on deferred replay!
			let ran = false;
			platform.authorizeDelivery(() => {
				if (!ran) {
					ran = true;
					platform.publish('w-dp', 'e', 'dp', { seq: false });
					platform.batch([{ topic: 'w-db', event: 'e', data: 'db', options: { seq: false } }]);
					platform.publishBatched([{ topic: 'w-dpb', event: 'e', data: 'dpb', options: { seq: false } }]);
					platform.publishWireBatch('w-dwb', 'e', [{ data: 'dwb' }], codec, { seq: false });
				}
				return true;
			});
			platform.send(wsPartial, 'w-trig', 'go', {});

			platform.publish = origPublish;
			platform.batch = origBatch;
			platform.publishBatched = origPublishBatched;
			platform.publishWireBatch = origPublishWireBatch;
			state.wsConnections.delete(wsPartial);
			await flushTick();
			return { wrapperCalls, busLog };
		`);

		expect(result.wrapperCalls).toEqual({
			publish: 1,
			batch: 2,
			publishBatched: 2,
			publishWireBatch: 1
		});
		expect(result.busLog).toEqual([
			{ lane: 'batch', topic: 'w-b1', data: 'b1', relayed: true },
			{ lane: 'batch', topic: 'w-b2', data: 'b2', relayed: true },
			{ lane: 'publishBatched', topic: 'w-slow-1', data: 's1', relayed: true },
			{ lane: 'publishBatched', topic: 'w-slow-2', data: 's2', relayed: true },
			{ lane: 'publish', topic: 'w-dp', data: 'dp', relayed: true },
			{ lane: 'batch', topic: 'w-db', data: 'db', relayed: true },
			{ lane: 'publishBatched', topic: 'w-dpb', data: 'dpb', relayed: true },
			{ lane: 'publishWireBatch', topic: 'w-dwb', data: 'dwb', relayed: true }
		]);
	});
});

(hasUWS ? describe : describe.skip)('surface parity on createTestServer', () => {
	let server;
	beforeAll(async () => {
		const { createTestServer } = await import('../src/testing.js');
		server = await createTestServer({
			egress: { windowMs: 60_000, topic: { messages: 2 } }
		});
	});
	afterAll(async () => { await server?.close(); });

	it('fires onCommit with relayed: false across all 6 lanes, skips egress refusals, and validates type', () => {
		const p = server.platform;
		const codec = { capability: 'test.harness:1', schemaVersion: 1, encode() { return null; } };
		const log = [];

		expect(p.publish('t1', 'e', 1, { onCommit: (c) => log.push(['pub', c]) })).toBe(false);
		expect(p.publish('t1', 'e', 2, { onCommit: (c) => log.push(['pub2', c]) })).toBe(false);
		// 3rd message on t1 is egress-refused: onCommit must NOT fire.
		expect(p.publish('t1', 'e', 3, { onCommit: (c) => log.push(['pub3-BUG', c]) })).toBe(false);

		p.batch([
			{ topic: 't2', event: 'e', data: 'a', options: { onCommit: (c) => log.push(['batch-per', c]) } },
			{ topic: 't1', event: 'e', data: 'b', options: { onCommit: (c) => log.push(['batch-refused-BUG', c]) } }
		], { onCommit: (c) => log.push(['batch-call', c]) });

		p.publishBatched([
			{ topic: 't3', event: 'e', data: 'x', options: { onCommit: (c) => log.push(['pb-per', c]) } }
		], { onCommit: (c) => log.push(['pb-call', c]) });

		p.publishWire('t4', 'e', 'w', codec, { onCommit: (c) => log.push(['wire', c]) });
		p.publishWireBatch('t5', 'e', [{ data: 'wb' }], codec, { onCommit: (c) => log.push(['wb', c]) });
		expect(p.relayCoalesced('t6', 'e', 'rc', 'k', { onCommit: (c) => log.push(['rc', c]) })).toBe(false);

		expect(log).toEqual([
			['pub', { relayed: false, seq: 1 }],
			['pub2', { relayed: false, seq: 2 }],
			['batch-per', { relayed: false, seq: 1 }],
			['batch-call', { index: 0, topic: 't2', event: 'e', data: 'a', relayed: false, seq: 1 }],
			['pb-per', { relayed: false, seq: 1 }],
			['pb-call', { index: 0, topic: 't3', event: 'e', data: 'x', relayed: false, seq: 1 }],
			['wire', { relayed: false, seq: 1 }],
			['wb', { index: 0, data: 'wb', seq: undefined, relayed: false }],
			['rc', { relayed: false }]
		]);

		expect(() => p.publish('t7', 'e', 1, { onCommit: /** @type {any} */ (123) })).toThrow(TypeError);
		expect(() => p.relayCoalesced('t7', 'e', 1, 'k', { onCommit: /** @type {any} */ (123) })).toThrow(TypeError);
	});

	it('isolates throwing per-entry onCommit, snapshots deferred publishBatched options, and skips onPublish when stateful wire.encode throws', async () => {
		const { createTestServer } = await import('../src/testing.js');
		const relayedFrames = [];
		const scheduler = createScheduler();
		const app = createInMemoryApp({ scheduler, faultEngine: { plan: (payload) => [{ delayMs: 0, payload }] } });
		const s = await createTestServer({
			__app: app,
			__uws: createInMemoryUwsHelpers(app),
			onPublish: (frame) => relayedFrames.push(frame)
		});
		try {
			const p = s.platform;
			// 1. Throwing per-entry onCommit on batch and publishBatched fast path still runs call-level & entry 1.
			const batchCall = [];
			let batchPer2 = 0;
			expect(() => p.batch([
				{ topic: 'tb1', event: 'e', data: 1, options: { onCommit: () => { throw new Error('t-per-0'); } } },
				{ topic: 'tb2', event: 'e', data: 2, options: { onCommit: () => { batchPer2++; } } }
			], { onCommit: (c) => batchCall.push(c.index) })).toThrow('t-per-0');
			expect(batchCall).toEqual([0, 1]);
			expect(batchPer2).toBe(1);

			const pbCall = [];
			let pbPer2 = 0;
			expect(() => p.publishBatched([
				{ topic: 'tpb', event: 'e', data: 1, options: { onCommit: () => { throw new Error('tpb-per-0'); } } },
				{ topic: 'tpb', event: 'e', data: 2, options: { onCommit: () => { pbPer2++; } } }
			], { onCommit: (c) => pbCall.push(c.index) })).toThrow('tpb-per-0');
			expect(pbCall).toEqual([0, 1]);
			expect(pbPer2).toBe(1);

			// 2. Mutating options object after deferred publishBatched does not alter snapshotted onCommit.
			const deferredCommits = [];
			const mutableOpts = { compress: true, onCommit: (c) => deferredCommits.push(c.index) };
			const client = app.connect();
			try {
				client.subscribe('defer-trigger', 1);
				await scheduler.run();
				await new Promise((r) => setTimeout(r, 10));
				let ran = false;
				p.authorizeDelivery(() => {
					if (!ran) {
						ran = true;
						p.publishBatched([{ topic: 'defer-pb', event: 'e', data: 1 }], mutableOpts);
						mutableOpts.compress = false;
						mutableOpts.onCommit = () => { throw new Error('mutated callback must not run'); };
					}
					return true;
				});
				p.publish('defer-trigger', 'go', {});
				expect(deferredCommits).toEqual([0]);
			} finally {
				client.close();
			}

			// 3. Throwing stateful wire.encode skips onPublish AND onCommit on publishWire and publishWireBatch!
			const throwingCodec = {
				capability: 't.throw.stateful:1',
				schemaVersion: 1,
				state: { onAttach() { return {}; } },
				encode() { throw new Error('codec boom'); }
			};
			const clientBin = app.connect();
			try {
				clientBin.send({ type: 'hello', caps: [throwingCodec.capability] });
				clientBin.subscribe('throw-room', 2);
				await scheduler.run();
				await new Promise((r) => setTimeout(r, 10));
				const beforeRelay = relayedFrames.length;
				const commits = [];
				expect(() => p.publishWire('throw-room', 'ev', { x: 1 }, throwingCodec, { onCommit: (c) => commits.push(c) })).toThrow('codec boom');
				expect(() => p.publishWireBatch('throw-room', 'ev', [{ data: { x: 2 } }], throwingCodec, { onCommit: (c) => commits.push(c) })).toThrow('codec boom');
				expect(relayedFrames.length).toBe(beforeRelay);
				expect(commits).toEqual([]);
			} finally {
				clientBin.close();
			}
		} finally {
			await s.close();
		}
	});

	it('never re-intercepts external-bus wrappers on createTestServer across batch, slow publishBatched, and deferred replay', async () => {
		const { createTestServer } = await import('../src/testing.js');
		const scheduler = createScheduler();
		const app = createInMemoryApp({ scheduler, faultEngine: { plan: (payload) => [{ delayMs: 0, payload }] } });
		const s = await createTestServer({ __app: app, __uws: createInMemoryUwsHelpers(app) });
		try {
			const p = s.platform;
			const busLog = [];
			const wrapperCalls = { publish: 0, batch: 0, publishBatched: 0, publishWireBatch: 0 };
			const compose = (u, b) => (u === undefined ? b : (c) => { u(c); b(c); });

			const origPublish = p.publish;
			const origBatch = p.batch;
			const origPublishBatched = p.publishBatched;
			const origPublishWireBatch = p.publishWireBatch;

			p.publish = (t, e, d, o) => {
				wrapperCalls.publish++;
				return origPublish.call(p, t, e, d, { ...(o || {}), onCommit: compose(o?.onCommit, () => busLog.push('pub:' + d)) });
			};
			p.batch = (m, o) => {
				wrapperCalls.batch++;
				return origBatch.call(p, m, { ...(o || {}), onCommit: compose(o?.onCommit, (c) => busLog.push('batch:' + c.data)) });
			};
			p.publishBatched = (m, o) => {
				wrapperCalls.publishBatched++;
				return origPublishBatched.call(p, m, { ...(o || {}), onCommit: compose(o?.onCommit, (c) => busLog.push('pb:' + c.data)) });
			};
			p.publishWireBatch = (t, e, entries, w, o) => {
				wrapperCalls.publishWireBatch++;
				return origPublishWireBatch.call(p, t, e, entries, w, { ...(o || {}), onCommit: compose(o?.onCommit, (c) => busLog.push('pwb:' + c.data)) });
			};

			const client = app.connect();
			client.subscribe('ts-slow-1', 1);
			await scheduler.run();

			p.batch([{ topic: 'ts-b', event: 'e', data: 'b1' }]);
			p.publishBatched([
				{ topic: 'ts-slow-1', event: 'e', data: 's1' },
				{ topic: 'ts-slow-2', event: 'e', data: 's2' }
			]);

			const codec = { capability: 't.wrap:1', schemaVersion: 1, encode() { return null; } };
			let ran = false;
			p.authorizeDelivery(() => {
				if (!ran) {
					ran = true;
					p.publish('ts-dp', 'e', 'dp');
					p.batch([{ topic: 'ts-db', event: 'e', data: 'db' }]);
					p.publishBatched([{ topic: 'ts-dpb', event: 'e', data: 'dpb' }]);
					p.publishWireBatch('ts-dwb', 'e', [{ data: 'dwb' }], codec);
				}
				return true;
			});
			origPublish.call(p, 'ts-slow-1', 'go', {});
			client.close();

			expect(wrapperCalls).toEqual({ publish: 1, batch: 2, publishBatched: 2, publishWireBatch: 1 });
			expect(busLog).toEqual(['batch:b1', 'pb:s1', 'pb:s2', 'pub:dp', 'batch:db', 'pb:dpb', 'pwb:dwb']);
		} finally {
			await s.close();
		}
	});
});

describe('surface parity on Vite dev (in-memory Duplex WebSocket)', () => {
	let dev;
	let capturedPlatform = null;
	beforeAll(async () => {
		dev = await bootViteDev({
			pluginOptions: { egress: { windowMs: 60_000, topic: { messages: 2 } } },
			handler: {
				open(_ws, { platform }) { capturedPlatform = platform; }
			}
		});
	}, 60_000);
	afterAll(async () => { await dev?.close(); });

	it('fires onCommit accurately across all 6 lanes and delivers committed frames to connected clients', async () => {
		const client = await connectInMemoryViteClient(dev);
		try {
			client.send({ type: 'subscribe', topic: 'v-room', ref: 1 });
			expect(await client.waitFor((f) => f?.type === 'subscribed' && f.topic === 'v-room')).not.toBeNull();
			expect(capturedPlatform).not.toBeNull();

			const log = [];
			const codec = { capability: 'test.vite:1', schemaVersion: 1, encode() { return null; } };
			expect(capturedPlatform.publish('v-room', 'ev', { n: 1 }, { onCommit: (c) => log.push(['pub1', c]) })).toBe(true);
			expect(capturedPlatform.publish('v-room', 'ev', { n: 2 }, { onCommit: (c) => log.push(['pub2', c]) })).toBe(true);
			// 3rd message crosses ceiling -> refused, no commit, no frame.
			expect(capturedPlatform.publish('v-room', 'ev', { n: 3 }, { onCommit: (c) => log.push(['pub3-BUG', c]) })).toBe(false);

			capturedPlatform.batch([
				{ topic: 'v-b', event: 'ev', data: 'a', options: { onCommit: (c) => log.push(['b-per', c]) } }
			], { onCommit: (c) => log.push(['b-call', c]) });

			capturedPlatform.publishBatched([
				{ topic: 'v-pb', event: 'ev', data: 'b', options: { onCommit: (c) => log.push(['pb-per', c]) } }
			], { onCommit: (c) => log.push(['pb-call', c]) });

			capturedPlatform.publishWire('v-w', 'ev', 'c', codec, { onCommit: (c) => log.push(['w', c]) });
			capturedPlatform.publishWireBatch('v-wb', 'ev', [{ data: 'd' }], codec, { onCommit: (c) => log.push(['wb', c]) });
			expect(capturedPlatform.relayCoalesced('v-rc', 'ev', 'e', 'k', { onCommit: (c) => log.push(['rc', c]) })).toBe(false);

			expect(await client.waitFor((f) => f?.topic === 'v-room' && f.data?.n === 2)).not.toBeNull();
			const receivedNs = client.parsedFrames
				.filter((e) => e.parsed?.topic === 'v-room' && e.parsed.event === 'ev')
				.map((e) => e.parsed.data.n);
			expect(receivedNs).toEqual([1, 2]);
			// Vite dev intentionally skips per-topic seq stamping (seq: null unless explicit).
			expect(log).toEqual([
				['pub1', { relayed: false, seq: null }],
				['pub2', { relayed: false, seq: null }],
				['b-per', { relayed: false, seq: null }],
				['b-call', { index: 0, topic: 'v-b', event: 'ev', data: 'a', relayed: false, seq: null }],
				['pb-per', { relayed: false, seq: null }],
				['pb-call', { index: 0, topic: 'v-pb', event: 'ev', data: 'b', relayed: false, seq: null }],
				['w', { relayed: false, seq: null }],
				['wb', { index: 0, data: 'd', seq: undefined, relayed: false }],
				['rc', { relayed: false }]
			]);
		} finally {
			client.close();
		}
	});

	it('isolates throwing per-entry onCommit in batch and publishBatched (fast + slow) and snapshots deferred options on Vite dev', async () => {
		const client = await connectInMemoryViteClient(dev);
		try {
			client.send({ type: 'subscribe', topic: 'v-err-s1', ref: 1 });
			expect(await client.waitFor((f) => f?.type === 'subscribed' && f.topic === 'v-err-s1')).not.toBeNull();

			const batchCall = [];
			let batchPer2 = 0;
			expect(() => capturedPlatform.batch([
				{ topic: 'v-err-b1', event: 'e', data: 1, options: { onCommit: () => { throw new Error('v-batch-0'); } } },
				{ topic: 'v-err-b2', event: 'e', data: 2, options: { onCommit: () => { batchPer2++; } } }
			], { onCommit: (c) => batchCall.push(c.index) })).toThrow('v-batch-0');
			expect(batchCall).toEqual([0, 1]);
			expect(batchPer2).toBe(1);

			const pbFastCall = [];
			let pbFastPer2 = 0;
			expect(() => capturedPlatform.publishBatched([
				{ topic: 'v-err-pbf', event: 'e', data: 1, options: { onCommit: () => { throw new Error('v-pbf-0'); } } },
				{ topic: 'v-err-pbf', event: 'e', data: 2, options: { onCommit: () => { pbFastPer2++; } } }
			], { onCommit: (c) => pbFastCall.push(c.index) })).toThrow('v-pbf-0');
			expect(pbFastCall).toEqual([0, 1]);
			expect(pbFastPer2).toBe(1);

			// Slow path (client holds v-err-s1 only, not v-err-s2).
			const pbSlowCall = [];
			let pbSlowPer2 = 0;
			expect(() => capturedPlatform.publishBatched([
				{ topic: 'v-err-s1', event: 'e', data: 1, options: { onCommit: () => { throw new Error('v-pbs-0'); } } },
				{ topic: 'v-err-s2', event: 'e', data: 2, options: { onCommit: () => { pbSlowPer2++; } } }
			], { onCommit: (c) => pbSlowCall.push(c.index) })).toThrow('v-pbs-0');
			expect(pbSlowCall).toEqual([0, 1]);
			expect(pbSlowPer2).toBe(1);

			// Deferred publishBatched option snapshot under authorizeDelivery.
			const deferredCommits = [];
			const mutableOpts = { compress: true, onCommit: (c) => deferredCommits.push(c.index) };
			let ran = false;
			capturedPlatform.authorizeDelivery(() => {
				if (!ran) {
					ran = true;
					capturedPlatform.publishBatched([{ topic: 'v-defer-pb', event: 'e', data: 1 }], mutableOpts);
					mutableOpts.compress = false;
					mutableOpts.onCommit = () => { throw new Error('mutated callback must not run'); };
				}
				return true;
			});
			capturedPlatform.publish('v-err-s1', 'go', {});
			expect(await client.waitFor((f) => f?.topic === 'v-err-s1' && f.event === 'go')).not.toBeNull();
			expect(deferredCommits).toEqual([0]);
		} finally {
			client.close();
		}
	});

	it('never re-intercepts external-bus wrappers on Vite dev across batch, slow publishBatched, and deferred replay', async () => {
		let wrapPlatform = null;
		const wrapDev = await bootViteDev({
			handler: {
				open(_ws, { platform }) { wrapPlatform = platform; }
			}
		});
		try {
			const client = await connectInMemoryViteClient(wrapDev);
			try {
				client.send({ type: 'subscribe', topic: 'vw-s1', ref: 1 });
				expect(await client.waitFor((f) => f?.type === 'subscribed' && f.topic === 'vw-s1')).not.toBeNull();

				const busLog = [];
				const wrapperCalls = { publish: 0, batch: 0, publishBatched: 0, publishWireBatch: 0 };
				const compose = (u, b) => (u === undefined ? b : (c) => { u(c); b(c); });

				const origPublish = wrapPlatform.publish;
				const origBatch = wrapPlatform.batch;
				const origPublishBatched = wrapPlatform.publishBatched;
				const origPublishWireBatch = wrapPlatform.publishWireBatch;

				wrapPlatform.publish = (t, e, d, o) => {
					wrapperCalls.publish++;
					return origPublish.call(wrapPlatform, t, e, d, { ...(o || {}), onCommit: compose(o?.onCommit, () => busLog.push('pub:' + d)) });
				};
				wrapPlatform.batch = (m, o) => {
					wrapperCalls.batch++;
					return origBatch.call(wrapPlatform, m, { ...(o || {}), onCommit: compose(o?.onCommit, (c) => busLog.push('batch:' + c.data)) });
				};
				wrapPlatform.publishBatched = (m, o) => {
					wrapperCalls.publishBatched++;
					return origPublishBatched.call(wrapPlatform, m, { ...(o || {}), onCommit: compose(o?.onCommit, (c) => busLog.push('pb:' + c.data)) });
				};
				wrapPlatform.publishWireBatch = (t, e, entries, w, o) => {
					wrapperCalls.publishWireBatch++;
					return origPublishWireBatch.call(wrapPlatform, t, e, entries, w, { ...(o || {}), onCommit: compose(o?.onCommit, (c) => busLog.push('pwb:' + c.data)) });
				};

				wrapPlatform.batch([{ topic: 'vw-b', event: 'e', data: 'b1' }]);
				wrapPlatform.publishBatched([
					{ topic: 'vw-s1', event: 'e', data: 's1' },
					{ topic: 'vw-s2', event: 'e', data: 's2' }
				]);
				expect(await client.waitFor((f) => f?.topic === 'vw-s1' && f.data === 's1')).not.toBeNull();

				const codec = { capability: 'v.wrap:1', schemaVersion: 1, encode() { return null; } };
				let ran = false;
				wrapPlatform.authorizeDelivery(() => {
					if (!ran) {
						ran = true;
						wrapPlatform.publish('vw-dp', 'e', 'dp');
						wrapPlatform.batch([{ topic: 'vw-db', event: 'e', data: 'db' }]);
						wrapPlatform.publishBatched([{ topic: 'vw-dpb', event: 'e', data: 'dpb' }]);
						wrapPlatform.publishWireBatch('vw-dwb', 'e', [{ data: 'dwb' }], codec);
					}
					return true;
				});
				origPublish.call(wrapPlatform, 'vw-s1', 'go', {});
				expect(await client.waitFor((f) => f?.topic === 'vw-s1' && f.event === 'go')).not.toBeNull();

				expect(wrapperCalls).toEqual({ publish: 1, batch: 2, publishBatched: 2, publishWireBatch: 1 });
				expect(busLog).toEqual(['batch:b1', 'pb:s1', 'pb:s2', 'pub:dp', 'batch:db', 'pb:dpb', 'pwb:dwb']);
			} finally {
				client.close();
			}
		} finally {
			await wrapDev.close();
		}
	});
});
