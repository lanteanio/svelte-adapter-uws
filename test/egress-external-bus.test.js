// External bus egress configuration, public egress ledger export
// (`svelte-adapter-uws/egress`), and the deliver-as-received seam
// (`platform.deliverReceived`).
//
// Proves:
// 1. Public `svelte-adapter-uws/egress` entry point exports the ledger, option
//    normalizer, strict validators, byte-pricing helpers, and defaults (off by
//    default, accepts both `tenantOf` and bus-shaped `egressTenantOf`, accepts
//    both raw EgressOptions and normalized options).
// 2. `platform.deliverReceived` across all 3 surfaces (built production runtime
//    in a real Node worker_threads Worker, createTestServer, and Vite dev):
//    - NEVER charges local egress ceilings and NEVER refuses even when local
//      topic and tenant ceilings are 100% exhausted (while local `publish` IS
//      still charged and refused!).
//    - NEVER re-relays to sibling workers (0 parentPort frames).
//    - NEVER bumps publishCountWindow or draws topicSeqs; monotonically updates
//      maxSeenSeq for explicit external seqs.
//    - Preserves explicit external `seq` (number & bigint), `jitterMs`,
//      optional binary `wire` codec delivery + JSON fallback, `resumeBuffers`
//      capture, and `authorizeDelivery` recipient policy + deferral ordering.
//    - Rejects `seq: true`, invalid `seq`, non-string topic/event, and invalid
//      `wire` options.

import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
	createEgressAccount,
	normalizeEgressOptions,
	assertEgressOptions,
	assertEgressTenantResolver,
	envelopeWireBytes,
	binaryFrameChargeBytes,
	EGRESS_DEFAULT_WINDOW_MS
} from 'svelte-adapter-uws/egress';
import { parseBinaryFrame } from '../src/runtime/wire.js';
import { buildFixtureOnce } from './helpers/fixture-build.js';
import { variantOut } from './fixture/variants.js';
import { hasUWS } from './helpers/real-runtime.js';
import { bootViteDev } from './helpers/vite-dev.js';
import { connectInMemoryViteClient } from './helpers/in-memory-vite-client.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

describe('public svelte-adapter-uws/egress entry point', () => {
	it('defaults to off and never refuses apps that did not opt in', () => {
		expect(EGRESS_DEFAULT_WINDOW_MS).toBe(1000);
		for (const raw of [undefined, null, {}]) {
			const acc = createEgressAccount(raw === undefined ? undefined : { options: raw });
			expect(acc.enabled).toBe(false);
			expect(acc.config.topicEnabled).toBe(false);
			expect(acc.tenantEnabled).toBe(false);
			expect(acc.admit('any-topic', 'any-tenant', 10_000, 100_000)).toBe(true);
		}
	});

	it('validates raw egress options and egressTenantOf identically to the adapter', () => {
		expect(() => assertEgressOptions(undefined)).not.toThrow();
		expect(() => assertEgressOptions(null)).not.toThrow();
		expect(() => assertEgressOptions({ windowMs: 5000, topic: { messages: 10 }, tenant: { bytes: 4096 } })).not.toThrow();
		expect(() => assertEgressOptions(/** @type {any} */ (42))).toThrow(Error);
		expect(() => assertEgressOptions({ topic: /** @type {any} */ ('bad') })).toThrow(Error);
		expect(() => assertEgressOptions({ topic: { messages: -1 } })).toThrow(Error);
		expect(() => assertEgressOptions({ maxKeys: 512 })).toThrow(Error);
		expect(() => assertEgressOptions({ windowMs: 0 })).toThrow(Error);

		expect(() => assertEgressTenantResolver(undefined)).not.toThrow();
		expect(() => assertEgressTenantResolver(null)).not.toThrow();
		expect(() => assertEgressTenantResolver((topic) => topic.split(':')[0])).not.toThrow();
		expect(() => assertEgressTenantResolver(/** @type {any} */ ('not-a-fn'))).toThrow(TypeError);

		// createEgressAccount validates raw options and egressTenantOf on intake.
		expect(() => createEgressAccount({ options: { topic: { messages: -1 } } })).toThrow(Error);
		expect(() => createEgressAccount({ options: { topic: { messages: 1 } }, egressTenantOf: /** @type {any} */ (42) })).toThrow(TypeError);
	});

	it('accepts bus config shape { options, egressTenantOf }, enforces topic + tenant ceilings, and reports refusals and pricing', () => {
		let nowMs = 1000;
		const refusals = [];
		const invalidTenants = [];
		const rawOptions = {
			windowMs: 1000,
			topic: { messages: 2 },
			tenant: { messages: 3, bytes: 100 }
		};
		const account = createEgressAccount({
			options: rawOptions,
			egressTenantOf: (topic) => {
				if (topic.startsWith('bad:')) return /** @type {any} */ (123);
				const idx = topic.indexOf(':');
				return idx === -1 ? null : topic.slice(0, idx);
			},
			clock: () => nowMs,
			onRefused: (scope, topic, dimension, limit) => refusals.push({ scope, topic, dimension, limit }),
			onResolverInvalid: (raw) => invalidTenants.push(raw)
		});

		expect(account.enabled).toBe(true);
		expect(account.config.topicEnabled).toBe(true);
		expect(account.tenantEnabled).toBe(true);
		expect(account.bytesEnabled).toBe(true);

		// Helper pricing exports work cleanly.
		const env = '{"topic":"t1:a","event":"e","data":"ok"}';
		expect(envelopeWireBytes(env, 2, true)).toBe(Buffer.byteLength(env) * 2);
		expect(binaryFrameChargeBytes(10, 1)).toBeGreaterThan(10);

		// Invalid tenant id reports once and degrades to unattributed (null).
		expect(account.resolveTenant('bad:room')).toBeNull();
		expect(invalidTenants).toEqual([123]);

		// Tenant acme gets 3 messages / 100 bytes across topics; each topic caps at 2 messages.
		const tenant = account.resolveTenant('acme:r1');
		expect(tenant).toBe('acme');
		expect(account.admit('acme:r1', tenant, 1, 1)).toBe(true);
		account.charge('acme:r1', tenant, 1, 1, 40);
		expect(account.admit('acme:r1', tenant, 1, 1)).toBe(true);
		account.charge('acme:r1', tenant, 1, 1, 40);
		// 3rd message on acme:r1 hits topic ceiling (2).
		expect(account.admit('acme:r1', tenant, 1, 1)).toBe(false);
		expect(refusals.at(-1)).toEqual({ scope: 'topic', topic: 'acme:r1', dimension: 'messages', limit: 2 });

		// Different topic under same tenant acme: 80/100 bytes spent, 1 more message fits.
		expect(account.admit('acme:r2', tenant, 1, 1)).toBe(true);
		account.charge('acme:r2', tenant, 1, 1, 30);
		// Next publish on acme:r3 hits tenant ceiling (messages 3 and bytes 110 > 100).
		expect(account.admit('acme:r3', tenant, 1, 1)).toBe(false);
		expect(refusals.at(-1).scope).toBe('tenant');

		// Advancing past windowMs rotates the window cleanly.
		nowMs += 1000;
		expect(account.admit('acme:r1', tenant, 1, 1)).toBe(true);
		expect(normalizeEgressOptions(rawOptions).bytesEnabled).toBe(true);
	});

	it('rejects forged duck-typed normalized options while trusting genuine normalizeEgressOptions output', () => {
		const forged = {
			topicEnabled: true,
			tenantEnabled: true,
			bytesEnabled: false,
			windowMs: 1000,
			topic: { messages: -1 },
			tenant: {}
		};
		expect(() => createEgressAccount({ options: /** @type {any} */ (forged) })).toThrow(Error);

		const genuine = normalizeEgressOptions({ windowMs: 1000, topic: { messages: 2 } });
		const acc = createEgressAccount({ options: genuine });
		expect(acc.enabled).toBe(true);
		expect(acc.admit('r', null, 1, 1)).toBe(true);
		acc.charge('r', null, 1, 1, 10);
		expect(acc.admit('r', null, 1, 1)).toBe(true);
		acc.charge('r', null, 1, 1, 10);
		expect(acc.admit('r', null, 1, 1)).toBe(false);
	});

	it('validates container shape, conflicting/invalid tenant resolvers, and callback options strictly', () => {
		expect(() => createEgressAccount(/** @type {any} */ ([]))).toThrow(TypeError);
		expect(() => createEgressAccount(/** @type {any} */ ('bad'))).toThrow(TypeError);

		const fnA = (t) => t.split(':')[0];
		const fnB = (t) => t.split('/')[0];
		// Identical resolver in both aliases is accepted.
		expect(() => createEgressAccount({ options: { topic: { messages: 1 } }, tenantOf: fnA, egressTenantOf: fnA })).not.toThrow();
		// Different resolvers throw TypeError.
		expect(() => createEgressAccount({ options: { topic: { messages: 1 } }, tenantOf: fnA, egressTenantOf: fnB })).toThrow(TypeError);
		// Invalid egressTenantOf alongside valid tenantOf throws TypeError.
		expect(() => createEgressAccount({ options: { topic: { messages: 1 } }, tenantOf: fnA, egressTenantOf: /** @type {any} */ ('bad') })).toThrow(TypeError);
		// Invalid tenantOf alongside valid egressTenantOf throws TypeError.
		expect(() => createEgressAccount({ options: { topic: { messages: 1 } }, tenantOf: /** @type {any} */ (42), egressTenantOf: fnB })).toThrow(TypeError);

		// Optional callbacks must be functions when non-nullish, and read only once.
		for (const key of ['clock', 'onRefused', 'onResolverInvalid', 'onEvicted']) {
			expect(() => createEgressAccount({ [key]: /** @type {any} */ (123) }), key).toThrow(TypeError);
			expect(() => createEgressAccount({ [key]: /** @type {any} */ ('fn') }), key).toThrow(TypeError);
			expect(() => createEgressAccount({ [key]: null }), key + ':null').not.toThrow();
			expect(() => createEgressAccount({ [key]: undefined }), key + ':undef').not.toThrow();
		}

		const getterReads = { clock: 0, onRefused: 0, onResolverInvalid: 0, onEvicted: 0 };
		const singleReadIo = {
			options: { windowMs: 1000, topic: { messages: 1 } },
			get clock() { getterReads.clock++; return () => 1000; },
			get onRefused() { getterReads.onRefused++; return () => {}; },
			get onResolverInvalid() { getterReads.onResolverInvalid++; return () => {}; },
			get onEvicted() { getterReads.onEvicted++; return () => {}; }
		};
		expect(() => createEgressAccount(singleReadIo)).not.toThrow();
		expect(getterReads).toEqual({ clock: 1, onRefused: 1, onResolverInvalid: 1, onEvicted: 1 });
	});
});

(hasUWS ? describe : describe.skip)('platform.deliverReceived on built production runtime', () => {
	let builtDir;
	beforeAll(() => {
		if (!buildFixtureOnce('default')) throw new Error('production fixture failed to build');
		builtDir = path.join(ROOT, 'test/fixture', variantOut('default'));
	}, 120_000);

	function runInProductionWorker(scenarioBody) {
		const configUrl = pathToFileURL(path.join(builtDir, 'handler/config.js')).href;
		const platformUrl = pathToFileURL(path.join(builtDir, 'handler/platform.js')).href;
		const stateUrl = pathToFileURL(path.join(builtDir, 'handler/state.js')).href;
		const egressUrl = pathToFileURL(path.join(builtDir, 'handler/egress-budget.js')).href;
		const utilsUrl = pathToFileURL(path.join(builtDir, 'utils.js')).href;

		const workerCode = `
			import { parentPort } from 'node:worker_threads';
			import { app } from ${JSON.stringify(configUrl)};
			import { platform } from ${JSON.stringify(platformUrl)};
			import * as state from ${JSON.stringify(stateUrl)};
			import { configureEgress } from ${JSON.stringify(egressUrl)};
			import { WS_SUBSCRIPTIONS, WS_CAPS, WS_TOPIC_IDS, WS_PLATFORM } from ${JSON.stringify(utilsUrl)};
			app.ws('/__worker-test', {});

			function makeSocket(topics = [], caps = [], extraUd = {}) {
				const ud = {
					[WS_SUBSCRIPTIONS]: new Set(topics),
					[WS_CAPS]: new Set(caps),
					[WS_TOPIC_IDS]: { byName: new Map(topics.map((t, idx) => [t, idx + 1])), next: topics.length + 1 },
					[WS_PLATFORM]: platform,
					...extraUd
				};
				const sent = [];
				const ws = {
					sent,
					getUserData() { return ud; },
					send(payload, binary) { sent.push({ payload: binary ? Array.from(payload) : payload, binary: !!binary }); return 1; },
					getBufferedAmount() { return 0; },
					isSubscribed(topic) { return ud[WS_SUBSCRIPTIONS].has(topic); },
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
				workerData: { totalWorkers: 2, ioWorkers: 2, processId: 'proc-receiver' }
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

	it('is exempt from local egress charge/refusal, never re-relays, preserves seq/jitter/wire/resume, and enforces authorizeDelivery', async () => {
		const { result, relayMessages } = await runInProductionWorker(`
			configureEgress(
				{ windowMs: 60_000, topic: { messages: 1 }, tenant: { messages: 1 } },
				(topic) => topic.split(':')[0]
			);

			// 1. Fresh topic: call deliverReceived 5 times -> NEVER charges egress,
			//    so a subsequent local publish STILL has its full 1-message budget!
			const beforePublishCount = state.counters.publishCountWindow;
			const resumeBuf = { ws: {}, frames: [], overflow: false };
			state.resumeBuffers.set('t1:fresh', new Set([resumeBuf]));
			for (let i = 1; i <= 5; i++) {
				platform.deliverReceived('t1:fresh', 'sync', { i }, { seq: 100 + i, jitterMs: 250 });
			}
			state.resumeBuffers.delete('t1:fresh');
			const resumeCaptured = resumeBuf.frames;
			const afterDeliverPublishCount = state.counters.publishCountWindow;
			const freshTopicSeq = state.topicSeqs.get('t1:fresh') ?? null;
			const freshMaxSeen = state.maxSeenSeq.get('t1:fresh') ?? null;

			// Now local publish on t1:fresh STILL commits once (observed via onCommit),
			// and the 2nd local publish is refused by the 1-message ceiling!
			const localCommits = [];
			platform.publish('t1:fresh', 'local', { n: 1 }, { seq: false, relay: false, onCommit: (c) => localCommits.push({ n: 1, ...c }) });
			platform.publish('t1:fresh', 'local', { n: 2 }, { seq: false, relay: false, onCommit: (c) => localCommits.push({ n: 2, ...c }) });
			const localFirst = localCommits.some((c) => c.n === 1);
			const localSecond = localCommits.some((c) => c.n === 2);

			// 2. Even with topic + tenant ceilings 100% exhausted, deliverReceived STILL
			//    delivers binary wire frames + JSON fallback with explicit seq!
			const codec = {
				capability: 'ext.wire:1',
				schemaVersion: 2,
				encode(ev, data) { return Uint8Array.of(ev.length, data.v); }
			};
			const wsBin = makeSocket(['t1:fresh'], [codec.capability], { role: 'allowed' });
			const wsJson = makeSocket(['t1:fresh'], [], { role: 'allowed' });
			const wsDenied = makeSocket(['t1:fresh'], [codec.capability], { role: 'denied' });
			state.wsConnections.add(wsBin);
			state.wsConnections.add(wsJson);
			state.wsConnections.add(wsDenied);
			state.capCounts.adjust(null, wsBin.getUserData()[WS_CAPS]);
			state.capCounts.adjust(null, wsDenied.getUserData()[WS_CAPS]);

			// Single authorizeDelivery installation covers both recipient filtering AND deferred reentrancy!
			const deferOrder = [];
			let nestedIssued = false;
			const wsGate = makeSocket(['gate'], [], { role: 'allowed' });
			state.wsConnections.add(wsGate);
			platform.authorizeDelivery((ws, frame) => {
				if (ws === wsGate && !nestedIssued) {
					nestedIssued = true;
					deferOrder.push('policy:start');
					platform.deliverReceived('t1:fresh', 'after', { v: 88 }, { seq: 201, wire: codec });
					deferOrder.push('policy:end');
					return true;
				}
				if (ws === wsJson && frame?.event === 'after') deferOrder.push('delivered:after');
				return ws.getUserData().role === 'allowed';
			});
			const deliveredWire = platform.deliverReceived('t1:fresh', 'tick', { v: 77 }, { seq: 200n, wire: codec });
			platform.send(wsGate, 'gate', 'go', {});

			// Clean up sockets.
			state.capCounts.adjust(wsBin.getUserData()[WS_CAPS], null);
			state.capCounts.adjust(wsDenied.getUserData()[WS_CAPS], null);
			state.wsConnections.delete(wsBin);
			state.wsConnections.delete(wsJson);
			state.wsConnections.delete(wsDenied);
			state.wsConnections.delete(wsGate);

			// 4. Strict validation refusals.
			const badCalls = [
				['seq-true', () => platform.deliverReceived('t1:fresh', 'e', 1, { seq: true })],
				['seq-zero', () => platform.deliverReceived('t1:fresh', 'e', 1, { seq: 0 })],
				['seq-neg', () => platform.deliverReceived('t1:fresh', 'e', 1, { seq: -5 })],
				['seq-float', () => platform.deliverReceived('t1:fresh', 'e', 1, { seq: 1.5 })],
				['seq-str', () => platform.deliverReceived('t1:fresh', 'e', 1, { seq: '9' })],
				['seq-huge-bigint', () => platform.deliverReceived('t1:fresh', 'e', 1, { seq: 9007199254740993n })],
				['bad-topic', () => platform.deliverReceived(/** @type {any} */ (123), 'e', 1)],
				['bad-event', () => platform.deliverReceived('t1:fresh', /** @type {any} */ (null), 1)],
				['bad-wire', () => platform.deliverReceived('t1:fresh', 'e', 1, { wire: /** @type {any} */ ({}) })]
			];
			const rejected = [];
			for (const [name, fn] of badCalls) {
				try { fn(); rejected.push({ name, threw: false }); }
				catch (err) { rejected.push({ name, threw: true, type: err.name }); }
			}

			await flushTick();
			return {
				beforePublishCount,
				afterDeliverPublishCount,
				freshTopicSeq,
				freshMaxSeen,
				resumeCaptured,
				localFirst,
				localSecond,
				deliveredWire,
				binSent: wsBin.sent,
				jsonSent: wsJson.sent,
				deniedSent: wsDenied.sent,
				deferOrder,
				rejected
			};
		`);

		// ZERO relay messages ever crossed parentPort!
		expect(relayMessages).toEqual([]);

		// publishCountWindow and topicSeqs untouched by deliverReceived; maxSeenSeq advanced to 105.
		expect(result.afterDeliverPublishCount).toBe(result.beforePublishCount);
		expect(result.freshTopicSeq).toBeNull();
		expect(result.freshMaxSeen).toBe(105);

		// resumeBuffers captured all 5 frames with explicit seq and jitterMs (wire key "j")!
		expect(result.resumeCaptured).toHaveLength(5);
		expect(JSON.parse(result.resumeCaptured[0].envelope)).toEqual({
			topic: 't1:fresh', event: 'sync', data: { i: 1 }, seq: 101, epoch: expect.any(Number), j: 250
		});

		// Local egress still had its full 1-message allowance, then refused the 2nd local publish!
		expect(result.localFirst).toBe(true);
		expect(result.localSecond).toBe(false);

		// Even after ceiling exhaustion, deliverReceived delivered binary to wsBin, JSON to wsJson, and nothing to denied wsDenied!
		expect(result.deliveredWire).toBe(true);
		expect(result.deniedSent).toEqual([]);
		expect(result.binSent).toHaveLength(2);
		const firstBin = parseBinaryFrame(Uint8Array.from(result.binSent[0].payload));
		expect(firstBin).not.toBeNull();
		expect(firstBin.schemaVersion).toBe(2);
		expect(firstBin.seq).toBe(200);
		expect(firstBin.epoch).toBe(JSON.parse(result.resumeCaptured[0].envelope).epoch);
		expect(Array.from(firstBin.payload)).toEqual([4, 77]);

		expect(result.jsonSent).toHaveLength(2);
		expect(JSON.parse(result.jsonSent[0].payload)).toEqual({
			topic: 't1:fresh', event: 'tick', data: { v: 77 }, seq: 200, epoch: firstBin.epoch
		});
		expect(JSON.parse(result.jsonSent[1].payload)).toEqual({
			topic: 't1:fresh', event: 'after', data: { v: 88 }, seq: 201, epoch: firstBin.epoch
		});

		// Deferred ordering preserved!
		expect(result.deferOrder).toEqual(['policy:start', 'policy:end', 'delivered:after']);

		// Every invalid input rejected!
		for (const entry of result.rejected) {
			expect(entry.threw, entry.name).toBe(true);
		}
	});

	it('never routes deliverReceived({ wire }) through a caller-wrapped platform.publishWire and returns false on 0 local subscribers across all wire branches', async () => {
		const { result, relayMessages } = await runInProductionWorker(`
			const statelessCodec = { capability: 'wrap.stateless:1', schemaVersion: 1, encode(_e, d) { return Uint8Array.of(d.v); } };
			const statefulCodec = { capability: 'wrap.stateful:1', schemaVersion: 1, state: () => ({}), encode(_e, d) { return Uint8Array.of(d.v); } };
			const sharedCodec = { capability: 'wrap.shared:1', schemaVersion: 1, shared: true, encode(_e, d) { return Uint8Array.of(d.v); } };

			// External-bus 5-arg wrapper installed on platform.publishWire and platform.deliverReceived.
			const origPublishWire = platform.publishWire;
			const origDeliverReceived = platform.deliverReceived;
			let publishWireWrapperCalls = 0;
			let deliverReceivedWrapperCalls = 0;
			platform.publishWire = function wrappedPublishWire(topic, event, data, wire, options) {
				publishWireWrapperCalls++;
				return origPublishWire.call(platform, topic, event, data, wire, options);
			};
			platform.deliverReceived = function wrappedDeliverReceived(topic, event, data, options) {
				deliverReceivedWrapperCalls++;
				return origDeliverReceived.call(platform, topic, event, data, options);
			};

			// Socket subscribed ONLY to 'other-room' so capCounts has every codec capability,
			// forcing publishWire onto its stateful / shared / stateless branches while
			// 'empty-room' has 0 local subscribers!
			const wsOther = makeSocket(['other-room'], [statelessCodec.capability, statefulCodec.capability, sharedCodec.capability]);
			const wsTarget = makeSocket(['live-room'], [statelessCodec.capability]);
			state.wsConnections.add(wsOther);
			state.wsConnections.add(wsTarget);
			state.capCounts.adjust(null, wsOther.getUserData()[WS_CAPS]);
			state.capCounts.adjust(null, wsTarget.getUserData()[WS_CAPS]);

			// 1. 0 local subscribers on 'empty-room' -> deliverReceived returns false across all wire branches!
			const zeroJson = origDeliverReceived.call(platform, 'empty-room', 'ev', { v: 1 }, { seq: 1 });
			const zeroStateless = origDeliverReceived.call(platform, 'empty-room', 'ev', { v: 2 }, { seq: 2, wire: statelessCodec });
			const zeroStateful = origDeliverReceived.call(platform, 'empty-room', 'ev', { v: 3 }, { seq: 3, wire: statefulCodec });
			const zeroShared = origDeliverReceived.call(platform, 'empty-room', 'ev', { v: 4 }, { seq: 4, wire: sharedCodec });

			// 2. Direct deliverReceived({ seq: 5, wire }) with live subscriber -> bypasses wrapped publishWire!
			let serializationCount = 0;
			const immediateValue = {
				v: 5,
				toJSON() {
					serializationCount++;
					return { v: this.v };
				}
			};
			const liveDirect = origDeliverReceived.call(platform, 'live-room', 'tick', immediateValue, { seq: 5, wire: statelessCodec });

			// 3. Deferred deliverReceived({ seq: 6, wire }) under authorizeDelivery -> bypasses BOTH wrappers!
			let deferredTriggered = false;
			const wsGate = makeSocket(['gate-wrap'], []);
			state.wsConnections.add(wsGate);
			platform.authorizeDelivery((ws) => {
				if (ws === wsGate && !deferredTriggered) {
					deferredTriggered = true;
					origDeliverReceived.call(platform, 'live-room', 'tick', { v: 6 }, { seq: 6, wire: statelessCodec });
				}
				return true;
			});
			platform.send(wsGate, 'gate-wrap', 'go', {});

			// Restore platform methods and clean up sockets.
			platform.publishWire = origPublishWire;
			platform.deliverReceived = origDeliverReceived;
			state.capCounts.adjust(wsOther.getUserData()[WS_CAPS], null);
			state.capCounts.adjust(wsTarget.getUserData()[WS_CAPS], null);
			state.wsConnections.delete(wsOther);
			state.wsConnections.delete(wsTarget);
			state.wsConnections.delete(wsGate);

			await flushTick();
			return {
				publishWireWrapperCalls,
				deliverReceivedWrapperCalls,
				zeroJson,
				zeroStateless,
				zeroStateful,
				zeroShared,
				liveDirect,
				serializationCount,
				targetSent: wsTarget.sent
			};
		`);

		expect(relayMessages).toEqual([]);
		expect(result.publishWireWrapperCalls).toBe(0);
		expect(result.deliverReceivedWrapperCalls).toBe(0);
		expect(result.zeroJson).toBe(false);
		expect(result.zeroStateless).toBe(false);
		expect(result.zeroStateful).toBe(false);
		expect(result.zeroShared).toBe(false);
		expect(result.liveDirect).toBe(true);
		expect(result.serializationCount).toBe(1);
		expect(result.targetSent).toHaveLength(2);
		const bin1 = parseBinaryFrame(Uint8Array.from(result.targetSent[0].payload));
		const bin2 = parseBinaryFrame(Uint8Array.from(result.targetSent[1].payload));
		expect(bin1?.seq).toBe(5);
		expect(Array.from(bin1?.payload ?? [])).toEqual([5]);
		expect(bin2?.seq).toBe(6);
		expect(Array.from(bin2?.payload ?? [])).toEqual([6]);
	});
});

(hasUWS ? describe : describe.skip)('platform.deliverReceived parity on createTestServer', () => {
	let server;
	beforeAll(async () => {
		const { createTestServer } = await import('../src/testing.js');
		server = await createTestServer({
			egress: { windowMs: 60_000, topic: { messages: 1 } }
		});
	});
	afterAll(async () => { await server?.close(); });

	it('never charges egress, never refuses when exhausted, and validates seq/wire strictly', () => {
		const p = server.platform;
		// 3 deliverReceived calls on fresh topic leave local publish budget completely untouched.
		expect(p.deliverReceived('r-test', 'ev', { n: 1 }, { seq: 10 })).toBe(false);
		expect(p.deliverReceived('r-test', 'ev', { n: 2 }, { seq: 11n, jitterMs: 50 })).toBe(false);
		expect(p.deliverReceived('r-test', 'ev', { n: 3 }, { seq: false })).toBe(false);

		const committed = [];
		p.publish('r-test', 'local', 1, { onCommit: (c) => committed.push(c) });
		p.publish('r-test', 'local', 2, { onCommit: (c) => committed.push(c) });
		// 1st local publish admitted (and draws seq 1 since deliverReceived never touched topicSeqs);
		// 2nd local publish refused by ceiling!
		expect(committed).toEqual([{ relayed: false, seq: 1 }]);

		// Validation matches production.
		expect(() => p.deliverReceived('r-test', 'ev', 1, { seq: true })).toThrow(TypeError);
		expect(() => p.deliverReceived('r-test', 'ev', 1, { seq: -1 })).toThrow(TypeError);
		expect(() => p.deliverReceived('r-test', 'ev', 1, { wire: /** @type {any} */ ({}) })).toThrow(TypeError);
	});

	it('bypasses a 5-arg external-bus wrapper on platform.publishWire and returns false for 0 subscribers across wire codecs', () => {
		const p = server.platform;
		const statelessCodec = { capability: 't.wrap.stateless:1', schemaVersion: 1, encode(_e, d) { return Uint8Array.of(d.v); } };
		const statefulCodec = { capability: 't.wrap.stateful:1', schemaVersion: 1, state: () => ({}), encode(_e, d) { return Uint8Array.of(d.v); } };
		const sharedCodec = { capability: 't.wrap.shared:1', schemaVersion: 1, shared: true, encode(_e, d) { return Uint8Array.of(d.v); } };

		const origPublishWire = p.publishWire;
		let wrapperCalls = 0;
		p.publishWire = function wrappedPublishWire(topic, event, data, wire, options) {
			wrapperCalls++;
			return origPublishWire.call(p, topic, event, data, wire, options);
		};
		try {
			expect(p.deliverReceived('empty-t', 'ev', { v: 1 }, { seq: 5, wire: statelessCodec })).toBe(false);
			expect(p.deliverReceived('empty-t', 'ev', { v: 2 }, { seq: 6, wire: statefulCodec })).toBe(false);
			expect(p.deliverReceived('empty-t', 'ev', { v: 3 }, { seq: 7, wire: sharedCodec })).toBe(false);
			expect(wrapperCalls).toBe(0);
		} finally {
			p.publishWire = origPublishWire;
		}
	});
});

describe('platform.deliverReceived parity on Vite dev (in-memory Duplex WebSocket)', () => {
	let dev;
	let capturedPlatform = null;
	beforeAll(async () => {
		dev = await bootViteDev({
			pluginOptions: { egress: { windowMs: 60_000, topic: { messages: 1 } } },
			handler: {
				open(_ws, { platform }) { capturedPlatform = platform; }
			}
		});
	}, 60_000);
	afterAll(async () => { await dev?.close(); });

	it('delivers received frames exempt from exhausted local ceilings while preserving seq, jitterMs, and authorizeDelivery', async () => {
		const allowed = await connectInMemoryViteClient(dev, { headers: { 'x-role': 'ok' } });
		const denied = await connectInMemoryViteClient(dev, { headers: { 'x-role': 'no' } });
		try {
			for (const c of [allowed, denied]) {
				c.send({ type: 'subscribe', topic: 'v-ext', ref: 1 });
				expect(await c.waitFor((f) => f?.type === 'subscribed' && f.topic === 'v-ext')).not.toBeNull();
			}

			// Exhaust the 1-message local egress ceiling on v-ext.
			expect(capturedPlatform.publish('v-ext', 'local', { n: 1 })).toBe(true);
			expect(capturedPlatform.publish('v-ext', 'local', { n: 2 })).toBe(false);

			// Install delivery policy that allows only the first socket.
			let seenSockets = 0;
			const allowedWs = new Set();
			capturedPlatform.authorizeDelivery((ws) => {
				if (seenSockets === 0) allowedWs.add(ws);
				seenSockets++;
				return allowedWs.has(ws);
			});

			// deliverReceived bypasses local egress exhaustion, preserves seq + jitterMs,
			// and still enforces authorizeDelivery per recipient!
			expect(capturedPlatform.deliverReceived('v-ext', 'remote', { from: 'bus' }, { seq: 55, jitterMs: 120 })).toBe(true);

			const got = await allowed.waitFor((f) => f?.topic === 'v-ext' && f.event === 'remote');
			expect(got).not.toBeNull();
			expect(got.parsed).toEqual({
				topic: 'v-ext',
				event: 'remote',
				data: { from: 'bus' },
				seq: 55,
				epoch: capturedPlatform.topicEpoch('v-ext'),
				j: 120
			});

			// Denied client never received the remote frame.
			await new Promise((resolve) => setTimeout(resolve, 40));
			expect(denied.parsedFrames.some((e) => e.parsed?.event === 'remote')).toBe(false);
			// Denied client never saw local n:2 either (egress refused).
			expect(allowed.parsedFrames.some((e) => e.parsed?.event === 'local' && e.parsed.data?.n === 2)).toBe(false);

			expect(() => capturedPlatform.deliverReceived('v-ext', 'remote', 1, { seq: true })).toThrow(TypeError);
		} finally {
			allowed.close();
			denied.close();
		}
	});
});
