import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	createMessageAdmission,
	runAdmittedMessageHook,
	runAdmittedMessageWork
} from '../src/runtime/utils/message-admission.js';
import { setOperationalEventSink } from '../src/runtime/diagnostic.js';
import { assert, WS_CAPS, WS_PLATFORM, WS_STATS } from '../src/runtime/utils.js';
import { buildBinaryFrame } from '../src/runtime/wire.js';
import { createTransportMetricHooks } from '../src/runtime/transport-metrics.js';
import { buildFixtureOnce } from './helpers/fixture-build.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function isThenable(value) {
	return value !== null && (typeof value === 'object' || typeof value === 'function') && typeof value.then === 'function';
}

function deferred() {
	let resolve;
	let reject;
	const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
	return { promise, resolve, reject };
}

function fakeSocket(ud = {}) {
	const closes = [];
	return {
		closes,
		getUserData: () => ud,
		end(code, reason) { closes.push([code, reason]); }
	};
}

afterEach(() => {
	setOperationalEventSink(null);
	vi.restoreAllMocks();
});

describe('runAdmittedMessageWork synchronous fast paths', () => {
	it('returns synchronously without allocating a Promise when admission is disabled', () => {
		const admission = createMessageAdmission(undefined);
		const ws = fakeSocket();
		const events = [];
		setOperationalEventSink((record) => { events.push(record); });

		const syncResult = runAdmittedMessageWork(admission, ws, { data: new ArrayBuffer(8) }, () => 42, () => {});
		expect(syncResult).toBe(42);
		expect(isThenable(syncResult)).toBe(false);
		expect(ws.closes).toEqual([]);
		expect(events).toEqual([]);

		const threwResult = runAdmittedMessageWork(admission, ws, { data: new ArrayBuffer(8) }, () => {
			throw new Error('sync fail');
		}, () => {});
		expect(threwResult).toBeUndefined();
		expect(isThenable(threwResult)).toBe(false);
		expect(ws.closes).toEqual([[1011, 'Message handling error']]);
		expect(events.filter((e) => e.event === 'ws.message-work.failed')).toHaveLength(1);
	});

	it('handles async Promise resolve and reject when admission is disabled', async () => {
		const admission = createMessageAdmission(undefined);
		const ws = fakeSocket();
		const events = [];
		setOperationalEventSink((record) => { events.push(record); });

		const resolved = runAdmittedMessageWork(admission, ws, { data: new ArrayBuffer(4) }, async () => 'ok', () => {});
		expect(isThenable(resolved)).toBe(true);
		await expect(resolved).resolves.toBe('ok');
		expect(ws.closes).toEqual([]);

		const rejected = runAdmittedMessageWork(admission, ws, { data: new ArrayBuffer(4) }, async () => {
			throw new Error('async fail');
		}, () => {});
		expect(isThenable(rejected)).toBe(true);
		await expect(rejected).resolves.toBeUndefined();
		expect(ws.closes).toEqual([[1011, 'Message handling error']]);
		expect(events.filter((e) => e.event === 'ws.message-work.failed')).toHaveLength(1);
	});

	it('runs uncontended sync work synchronously and releases the concurrency slot immediately when admission is enabled', () => {
		const admission = createMessageAdmission({ perConnectionConcurrent: 1, globalConcurrent: 1 });
		const ws = fakeSocket();
		const onOverload = vi.fn();

		const result = runAdmittedMessageWork(admission, ws, { data: new ArrayBuffer(16) }, () => {
			expect(admission.active).toBe(1);
			return 'done';
		}, onOverload);
		expect(result).toBe('done');
		expect(isThenable(result)).toBe(false);
		expect(admission.active).toBe(0);
		expect(onOverload).not.toHaveBeenCalled();

		const throwResult = runAdmittedMessageWork(admission, ws, { data: new ArrayBuffer(16) }, () => {
			expect(admission.active).toBe(1);
			throw new Error('boom');
		}, onOverload);
		expect(throwResult).toBeUndefined();
		expect(isThenable(throwResult)).toBe(false);
		expect(admission.active).toBe(0);
		expect(ws.closes).toEqual([[1011, 'Message handling error']]);
	});

	it('releases the slot synchronously even when a test invariant failure throws', () => {
		const admission = createMessageAdmission({ perConnectionConcurrent: 1 });
		const ws = fakeSocket();
		expect(() => runAdmittedMessageWork(admission, ws, { data: new ArrayBuffer(4) }, () => {
			expect(admission.active).toBe(1);
			assert(false, 'test.sync.invariant');
		}, () => {})).toThrow('test.sync.invariant');
		expect(admission.active).toBe(0);
	});

	it('propagates async test invariant failures under enabled concurrency admission and drains queued waiters', async () => {
		const admission = createMessageAdmission({ perConnectionConcurrent: 1, maxQueue: 1 });
		const ws = fakeSocket();
		const gate = deferred();

		const first = runAdmittedMessageWork(admission, ws, { data: new ArrayBuffer(4) }, async () => {
			await gate.promise;
			assert(false, 'test.async.invariant');
		}, () => {});
		expect(admission.active).toBe(1);

		let queuedRan = false;
		const second = runAdmittedMessageWork(admission, ws, { data: new ArrayBuffer(4) }, () => {
			queuedRan = true;
			return 'drained';
		}, () => {});
		expect(admission.queued).toBe(1);

		gate.resolve();
		await expect(first).rejects.toThrow('test.async.invariant');
		await expect(second).resolves.toBe('drained');
		expect(queuedRan).toBe(true);
		expect(admission.active).toBe(0);
		expect(admission.queued).toBe(0);
	});

	it('releases concurrency permits without double-reading .then for hostile thenables and throwing constructor getters', async () => {
		const admission = createMessageAdmission({ perConnectionConcurrent: 1, maxQueue: 1 });
		const events = [];
		setOperationalEventSink((record) => { events.push(record); });

		// 1. Throwing .then getter releases permit synchronously and contains the error.
		const ws1 = fakeSocket();
		const throwingThenable = {};
		Object.defineProperty(throwingThenable, 'then', {
			get() { throw new Error('then getter boom'); }
		});
		const res1 = runAdmittedMessageWork(admission, ws1, { data: new ArrayBuffer(4) }, () => throwingThenable, () => {});
		expect(res1).toBeUndefined();
		expect(isThenable(res1)).toBe(false);
		expect(admission.active).toBe(0);
		expect(ws1.closes).toEqual([[1011, 'Message handling error']]);

		// 2. Native Promise with a throwing constructor getter releases permit and contains the error.
		const ws2 = fakeSocket();
		const badCtorPromise = Promise.resolve('ignored');
		Object.defineProperty(badCtorPromise, 'constructor', {
			get() { throw new Error('constructor getter boom'); }
		});
		const res2 = runAdmittedMessageWork(admission, ws2, { data: new ArrayBuffer(4) }, () => badCtorPromise, () => {});
		expect(isThenable(res2)).toBe(true);
		await expect(res2).resolves.toBeUndefined();
		expect(admission.active).toBe(0);
		expect(ws2.closes).toEqual([[1011, 'Message handling error']]);

		// 3. Single-read .then getter is read exactly once (both admission on and admission off).
		for (const gate of [admission, createMessageAdmission(undefined)]) {
			let reads = 0;
			const oneReadThenable = {
				get then() {
					reads++;
					if (reads > 1) throw new Error('then read twice');
					return (resolve) => { resolve('once'); };
				}
			};
			const ws3 = fakeSocket();
			const res3 = runAdmittedMessageWork(gate, ws3, { data: new ArrayBuffer(4) }, () => oneReadThenable, () => {});
			await expect(res3).resolves.toBe('once');
			expect(reads).toBe(1);
			expect(ws3.closes).toEqual([]);
			expect(gate.active).toBe(0);
		}
		expect(events.filter((e) => e.event === 'ws.message-work.failed')).toHaveLength(2);
	});

	it('calls onOverload synchronously and returns non-Promise on immediate rejection', () => {
		const admission = createMessageAdmission({ perConnectionRate: 1, rateWindowMs: 60_000 }, () => 0);
		const ws = fakeSocket();
		const overloads = [];
		const onOverload = (_ws, decision) => { overloads.push(decision); };

		expect(runAdmittedMessageWork(admission, ws, { data: new ArrayBuffer(4) }, () => 1, onOverload)).toBe(1);
		const rejected = runAdmittedMessageWork(admission, ws, { data: new ArrayBuffer(4) }, () => 2, onOverload);
		expect(rejected).toBeUndefined();
		expect(isThenable(rejected)).toBe(false);
		expect(overloads).toHaveLength(1);
		expect(overloads[0]).toMatchObject({ ok: false, reason: 'rate_limit', scope: 'connection' });

		// Closed sockets skip onOverload synchronously.
		admission.close(ws);
		const closedRes = runAdmittedMessageWork(admission, ws, { data: new ArrayBuffer(4) }, () => 3, onOverload);
		expect(closedRes).toBeUndefined();
		expect(isThenable(closedRes)).toBe(false);
		expect(overloads).toHaveLength(1);
	});

	it('retains independent ArrayBuffer and Uint8Array payload copies synchronously when queued', async () => {
		const admission = createMessageAdmission({ perConnectionConcurrent: 1, maxQueue: 2 });
		const ws = fakeSocket();
		const gate = deferred();
		const seen = [];

		const first = runAdmittedMessageWork(admission, ws, { data: new Uint8Array([1]).buffer }, async (_ws, ctx) => {
			seen.push(new Uint8Array(ctx.data)[0]);
			await gate.promise;
			return 'first';
		}, () => {});
		expect(isThenable(first)).toBe(true);
		expect(admission.active).toBe(1);

		const abBacking = new Uint8Array([10, 20]);
		const queuedAb = runAdmittedMessageWork(admission, ws, { data: abBacking.buffer }, (_ws, ctx) => {
			expect(ctx.data).toBeInstanceOf(ArrayBuffer);
			seen.push(new Uint8Array(ctx.data)[0]);
			return 'second';
		}, () => {});

		const viewBacking = new Uint8Array([99, 30, 40, 99]);
		const subView = new Uint8Array(viewBacking.buffer, 1, 2);
		const queuedView = runAdmittedMessageWork(admission, ws, { data: subView }, (_ws, ctx) => {
			expect(ctx.data).toBeInstanceOf(Uint8Array);
			seen.push(ctx.data[0]);
			return 'third';
		}, () => {});

		// Mutate source buffers immediately after enqueue (simulating uWS buffer reuse).
		abBacking[0] = 0xff;
		viewBacking[1] = 0xfe;

		expect(admission.queued).toBe(2);
		gate.resolve();
		await expect(Promise.all([first, queuedAb, queuedView])).resolves.toEqual(['first', 'second', 'third']);
		expect(seen).toEqual([1, 10, 30]);
		expect(admission.active).toBe(0);
		expect(admission.queued).toBe(0);
	});

	it('runAdmittedMessageHook avoids Promise allocation for absent, sync, or immediately rejected hooks', async () => {
		const disabled = createMessageAdmission(undefined);
		const ws = fakeSocket();
		const absent = runAdmittedMessageHook(disabled, undefined, ws, { data: new ArrayBuffer(4) }, () => {});
		expect(absent).toBeUndefined();
		expect(isThenable(absent)).toBe(false);

		const syncDisabled = runAdmittedMessageHook(disabled, () => {}, ws, { data: new ArrayBuffer(4) }, () => {});
		expect(syncDisabled).toBeUndefined();
		expect(isThenable(syncDisabled)).toBe(false);

		const strict = createMessageAdmission({ perConnectionRate: 2, rateWindowMs: 60_000 }, () => 0);
		const overloads = [];
		const first = runAdmittedMessageHook(strict, () => {}, ws, { data: new ArrayBuffer(4) }, (_w, d) => overloads.push(d));
		expect(first).toBeUndefined();
		expect(isThenable(first)).toBe(false);
		expect(strict.active).toBe(0);
		const second = runAdmittedMessageHook(strict, async () => {}, ws, { data: new ArrayBuffer(4) }, (_w, d) => overloads.push(d));
		expect(isThenable(second)).toBe(true);
		const third = runAdmittedMessageHook(strict, () => {}, ws, { data: new ArrayBuffer(4) }, (_w, d) => overloads.push(d));
		expect(third).toBeUndefined();
		expect(isThenable(third)).toBe(false);
		expect(overloads).toHaveLength(1);
		await second;
		expect(strict.active).toBe(0);
	});
});

describe('built runtime bumpInUserData and synchronous handler.js message path', () => {
	it('bumpInUserData updates messagesIn and bytesIn accurately when closeHookRegistered is true', async () => {
		expect(buildFixtureOnce('default')).toBe(true);
		const builtDir = path.join(ROOT, 'test/fixture/build');
		const metrics = await import(pathToFileURL(path.join(builtDir, 'handler/pressure-metrics.js')).href);

		const stats = { openedAt: 0, messagesIn: 0, messagesOut: 0, bytesIn: 0, bytesOut: 0 };
		const ud = { [WS_STATS]: stats };

		metrics.bumpInUserData(ud, new ArrayBuffer(128));
		expect(stats.messagesIn).toBe(1);
		expect(stats.bytesIn).toBe(128);

		metrics.bumpInUserData(ud, 'hello');
		expect(stats.messagesIn).toBe(2);
		expect(stats.bytesIn).toBe(133);

		// Safe no-op when WS_STATS is absent.
		expect(() => metrics.bumpInUserData({}, new ArrayBuffer(16))).not.toThrow();
	}, 180_000);

	it('dispatches 0x03 ingress and sync control frames synchronously with deduplicated getUserData and keeps ArrayBuffer for app hooks', async () => {
		expect(buildFixtureOnce('default')).toBe(true);
		const builtDir = path.join(ROOT, 'test/fixture/build');
		const configMod = await import(pathToFileURL(path.join(builtDir, 'handler/config.js')).href);
		const ingressMod = await import(pathToFileURL(path.join(builtDir, 'handler/ingress.js')).href);
		const hookBoundaryMod = await import(pathToFileURL(path.join(builtDir, 'utils/hook-boundary.js')).href);
		const { guardSocketReceiver } = await import(pathToFileURL(path.join(builtDir, 'utils/socket-receiver.js')).href);

		let capturedBehavior = null;
		const origWs = configMod.app.ws.bind(configMod.app);
		configMod.app.ws = (pattern, behavior) => {
			capturedBehavior = behavior;
			return origWs(pattern, behavior);
		};
		await import(pathToFileURL(path.join(builtDir, 'handler.js')).href);
		expect(capturedBehavior).not.toBeNull();

		const routed = [];
		const kind = 'sync.ingress.probe:1';
		ingressMod.registerIngress(kind, {
			decode(payload) { return payload[0]; },
			route(_ws, _target, value) { routed.push(value); }
		});

		const stats = { openedAt: 0, messagesIn: 0, messagesOut: 0, bytesIn: 0, bytesOut: 0 };
		const sent = [];
		const ud = {
			[WS_PLATFORM]: { requestId: 'req-sync' },
			[WS_STATS]: stats,
			[WS_CAPS]: new Set([ingressMod.WIRE_INGRESS_CAP])
		};
		let getUserDataCalls = 0;
		const ws = {
			getUserData() {
				getUserDataCalls++;
				return ud;
			},
			send(payload) { sent.push(payload); return 1; },
			getBufferedAmount() { return 0; },
			end() {},
			close() {}
		};
		// As the open handler does with every socket.
		guardSocketReceiver(ws);
		expect(ingressMod.bindIngress(ud, ws, 9, kind)).toBe(true);

		// 1. Binary 0x03 ingress frame with sync route returns synchronously (no Promise).
		const wireFrame = buildBinaryFrame(1, 9, 1, new Uint8Array([77]));
		const ingressBuf = wireFrame.buffer.slice(wireFrame.byteOffset, wireFrame.byteOffset + wireFrame.byteLength);
		getUserDataCalls = 0;
		const ingressOutcome = capturedBehavior.message(ws, ingressBuf, true);
		expect(ingressOutcome).toBeUndefined();
		expect(isThenable(ingressOutcome)).toBe(false);
		expect(routed).toEqual([77]);
		// The same user data reaches dispatch, including through the metrics wrapper.
		expect(getUserDataCalls).toBe(1);
		expect(stats.messagesIn).toBe(1);
		expect(stats.bytesIn).toBe(ingressBuf.byteLength);

		// 1b. Wrapped with transportMeasuredMessage, 0x03 ingress stays 100% synchronous with zero Promises.
		const metricIncs = [];
		const measured = createTransportMetricHooks(
			{ wsMessages: { inc(labels) { metricIncs.push(labels); } } },
			() => 0
		).instrumentWebSocket(capturedBehavior);
		getUserDataCalls = 0;
		const measuredOutcome = measured.message(ws, ingressBuf, true);
		expect(measuredOutcome).toBeUndefined();
		expect(isThenable(measuredOutcome)).toBe(false);
		expect(routed).toEqual([77, 77]);
		expect(getUserDataCalls).toBe(1);
		expect(metricIncs).toEqual([{ kind: 'binary', outcome: 'ok' }]);
		expect(stats.messagesIn).toBe(2);
		expect(stats.bytesIn).toBe(ingressBuf.byteLength * 2);

		// 2. Synchronous control frame (reply with unknown ref) calls ws.getUserData() exactly ONCE and returns non-Promise.
		const replyBytes = new TextEncoder().encode('{"type":"reply","ref":123,"data":1}');
		const replyBuf = replyBytes.buffer.slice(replyBytes.byteOffset, replyBytes.byteOffset + replyBytes.byteLength);
		getUserDataCalls = 0;
		const replyOutcome = capturedBehavior.message(ws, replyBuf, false);
		expect(replyOutcome).toBeUndefined();
		expect(isThenable(replyOutcome)).toBe(false);
		expect(getUserDataCalls).toBe(1);
		expect(stats.messagesIn).toBe(3);
		expect(stats.bytesIn).toBe(ingressBuf.byteLength * 2 + replyBuf.byteLength);

		// 3. Generic app message hooks still receive ArrayBuffer (not Uint8Array) for non-0x03 binary and text frames.
		const receivedDataTypes = [];
		hookBoundaryMod.createOpenContext({
			message(_ws, ctx) {
				receivedDataTypes.push({ isArrayBuffer: ctx.data instanceof ArrayBuffer, isBinary: ctx.isBinary, byteLength: ctx.data.byteLength });
			}
		}, ud[WS_PLATFORM], ws);

		const binPayload = new Uint8Array([0x01, 0x02, 0x03]).buffer;
		getUserDataCalls = 0;
		await capturedBehavior.message(ws, binPayload, true);
		expect(getUserDataCalls).toBe(1);

		const textBytes = new TextEncoder().encode('{"topic":"room","data":1}');
		const textPayload = textBytes.buffer.slice(textBytes.byteOffset, textBytes.byteOffset + textBytes.byteLength);
		getUserDataCalls = 0;
		await capturedBehavior.message(ws, textPayload, false);
		expect(getUserDataCalls).toBe(1);

		// Malformed control-shaped text frame also forwards ArrayBuffer with a single getUserData() call.
		const malformedBytes = new TextEncoder().encode('{"type":bad');
		const malformedPayload = malformedBytes.buffer.slice(malformedBytes.byteOffset, malformedBytes.byteOffset + malformedBytes.byteLength);
		getUserDataCalls = 0;
		await capturedBehavior.message(ws, malformedPayload, false);
		expect(getUserDataCalls).toBe(1);

		expect(receivedDataTypes).toEqual([
			{ isArrayBuffer: true, isBinary: true, byteLength: 3 },
			{ isArrayBuffer: true, isBinary: false, byteLength: textPayload.byteLength },
			{ isArrayBuffer: true, isBinary: false, byteLength: malformedPayload.byteLength }
		]);

		// 4. A real stateful codec uses the same synchronous production path.
		const { createCommandBundler } = await import('../src/plugins/smooth/client.js');
		const { smoothCommandV2IngressCodec } = await import('../src/plugins/smooth/server.js');
		const sequence = [];
		const record = (_ws, _target, msg) => { sequence.push(msg); };
		const smooth = smoothCommandV2IngressCodec({ onBatch: record, onAction: record, onCenter: record, onCenterClear: record });
		ingressMod.registerIngress(smooth.kind, smooth);
		expect(ingressMod.bindIngress(ud, ws, 10, smooth.kind, 'shape')).toBe(true);
		const bundler = createCommandBundler({
			maxBatch: 1,
			send(payload, version) {
				const frame = buildBinaryFrame(version, 10, 0, payload);
				getUserDataCalls = 0;
				expect(capturedBehavior.message(ws, frame.slice().buffer, true)).toBeUndefined();
				expect(getUserDataCalls).toBe(1);
				return true;
			}
		});
		bundler.push(20000, 'first');
		bundler.acknowledge(20000);
		bundler.sendCenter(4, 3);
		bundler.sendAction({ data: 'select' });
		bundler.sendCenterClear();
		bundler.push(20001, 'next');
		bundler.destroy();
		expect(sequence).toEqual([
			{ op: 'batch', absolute: true, entries: [{ id: 20000, input: 'first' }] },
			{ op: 'center', x: 4, y: 3 },
			{ op: 'action', data: 'select' },
			{ op: 'center-clear' },
			{ op: 'batch', absolute: false, entries: [{ id: 20001, input: 'next' }] }
		]);
	}, 180_000);
});
