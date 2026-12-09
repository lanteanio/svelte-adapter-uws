import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import vm from 'node:vm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { setOperationalEventSink } from '../src/runtime/diagnostic.js';
import {
	copyTransientArrayBuffer,
	runCloseHook
} from '../src/runtime/utils/hook-boundary.js';
import {
	createMessageAdmission,
	runAdmittedMessageHook
} from '../src/runtime/utils/message-admission.js';
import {
	WS_CAPS,
	WS_PLATFORM,
	WS_SESSION_ID,
	WS_STATS,
	WS_SUBSCRIPTIONS
} from '../src/runtime/utils.js';
import { buildBinaryFrame } from '../src/runtime/wire.js';
import { buildFixtureOnce } from './helpers/fixture-build.js';
import { hasUWS } from './helpers/real-runtime.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const describeUWS = hasUWS ? describe : describe.skip;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function deferred() {
	let resolve;
	const promise = new Promise((done) => { resolve = done; });
	return { promise, resolve };
}

function delay(ms) {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function fakeSocket(ud = {}) {
	return {
		getUserData: () => ud,
		send() { return 1; },
		getBufferedAmount() { return 0; },
		end() {},
		close() {}
	};
}

/**
 * Simulate uWebSockets.js's single reusable native receive scratch buffer.
 * Each write copies into the same underlying ArrayBuffer, and `clobber()`
 * overwrites it immediately after the synchronous callback returns.
 */
function createScratchBuffer(size = 256) {
	const buffer = new ArrayBuffer(size);
	const view = new Uint8Array(buffer);
	return {
		buffer,
		view,
		writeText(text) {
			view.fill(0);
			const bytes = encoder.encode(text);
			view.set(bytes, 0);
			return bytes.byteLength;
		},
		writeBytes(bytes) {
			view.fill(0);
			view.set(bytes, 0);
		},
		clobber(fillByte = 0xee) {
			view.fill(fillByte);
		}
	};
}

let activeServer = null;
const activeClients = [];

afterEach(async () => {
	for (const ws of activeClients.splice(0)) {
		try { ws.terminate(); } catch { /* already closed */ }
	}
	await activeServer?.close();
	activeServer = null;
	setOperationalEventSink(null);
	vi.restoreAllMocks();
});

describe('transient transport buffer isolation', () => {
	it('copyTransientArrayBuffer isolates ArrayBuffer and views and fast-paths zero-byte inputs', () => {
		const sliceSpy = vi.spyOn(ArrayBuffer.prototype, 'slice');

		const emptyAb = new ArrayBuffer(0);
		const copiedEmptyAb = copyTransientArrayBuffer(emptyAb);
		expect(copiedEmptyAb).toBeInstanceOf(ArrayBuffer);
		expect(copiedEmptyAb).not.toBe(emptyAb);
		expect(copiedEmptyAb.byteLength).toBe(0);
		expect(sliceSpy).not.toHaveBeenCalled();

		const emptyView = new Uint8Array(0);
		const copiedEmptyView = copyTransientArrayBuffer(emptyView);
		expect(copiedEmptyView).toBeInstanceOf(ArrayBuffer);
		expect(copiedEmptyView.byteLength).toBe(0);
		expect(sliceSpy).not.toHaveBeenCalled();

		// Detaching one returned empty buffer cannot affect another.
		if (typeof copiedEmptyAb.transfer === 'function') {
			copiedEmptyAb.transfer();
			expect(copiedEmptyAb.detached).toBe(true);
			expect(copiedEmptyView.detached).toBe(false);
		}

		const scratch = new Uint8Array([10, 20, 30, 40, 50]);
		const abCopy = copyTransientArrayBuffer(scratch.buffer);
		expect(abCopy).toBeInstanceOf(ArrayBuffer);
		expect(abCopy).not.toBe(scratch.buffer);
		expect(sliceSpy).toHaveBeenCalledTimes(1);

		const sub = new Uint8Array(scratch.buffer, 1, 3);
		const viewCopy = copyTransientArrayBuffer(sub);
		expect(viewCopy).toBeInstanceOf(ArrayBuffer);
		expect(viewCopy.byteLength).toBe(3);

		const dvBacking = new Uint8Array([9, 8, 7, 6, 5, 4, 3, 2]);
		const dv = new DataView(dvBacking.buffer, 2, 4);
		const dvCopy = copyTransientArrayBuffer(dv);
		expect(dvCopy).toBeInstanceOf(ArrayBuffer);
		expect(dvCopy.byteLength).toBe(4);
		dvBacking.fill(0xee);
		expect([...new Uint8Array(dvCopy)]).toEqual([7, 6, 5, 4]);

		const crossRealmAb = vm.runInNewContext('const b = new ArrayBuffer(8); new Uint8Array(b).set([1, 2, 3, 4, 5, 6, 7, 8]); b');
		expect(crossRealmAb instanceof ArrayBuffer).toBe(false);
		const crossRealmCopy = copyTransientArrayBuffer(crossRealmAb);
		expect(crossRealmCopy).toBeInstanceOf(ArrayBuffer);
		expect(crossRealmCopy).not.toBe(crossRealmAb);
		new Uint8Array(crossRealmAb).fill(0xaa);
		expect([...new Uint8Array(crossRealmCopy)]).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);

		const crossRealmEmpty = vm.runInNewContext('new ArrayBuffer(0)');
		const crossRealmEmptyCopy = copyTransientArrayBuffer(crossRealmEmpty);
		expect(crossRealmEmptyCopy).toBeInstanceOf(ArrayBuffer);
		expect(crossRealmEmptyCopy).not.toBe(crossRealmEmpty);
		expect(crossRealmEmptyCopy.byteLength).toBe(0);

		const sab = new SharedArrayBuffer(8);
		expect(copyTransientArrayBuffer(sab)).toBe(sab);
		expect(copyTransientArrayBuffer('plain-text')).toBe('plain-text');

		scratch.fill(0xff);
		expect([...new Uint8Array(abCopy)]).toEqual([10, 20, 30, 40, 50]);
		expect([...new Uint8Array(viewCopy)]).toEqual([20, 30, 40]);

		expect(copyTransientArrayBuffer(undefined)).toBeUndefined();
		expect(copyTransientArrayBuffer(null)).toBeNull();
	});

	it('isolates async message hooks from scratch buffer mutation when messageAdmission is disabled', async () => {
		const admission = createMessageAdmission(undefined);
		const scratch = createScratchBuffer(32);
		const sliceSpy = vi.spyOn(ArrayBuffer.prototype, 'slice');
		const seen = [];

		const hook = async (_ws, ctx) => {
			expect(ctx.data).toBeInstanceOf(ArrayBuffer);
			expect(ctx.data).not.toBe(scratch.buffer);
			await Promise.resolve();
			await delay(5);
			seen.push([...new Uint8Array(ctx.data).subarray(0, 4)]);
		};

		scratch.writeBytes([1, 2, 3, 4]);
		const p1 = runAdmittedMessageHook(admission, hook, fakeSocket(), { data: scratch.buffer, isBinary: true }, vi.fn());
		// Simulate uWS overwriting its scratch buffer immediately after synchronous return.
		scratch.clobber(0xaa);

		scratch.writeBytes([5, 6, 7, 8]);
		const p2 = runAdmittedMessageHook(admission, hook, fakeSocket(), { data: scratch.buffer, isBinary: true }, vi.fn());
		scratch.clobber(0xbb);

		await Promise.all([p1, p2]);
		expect(seen).toEqual([[1, 2, 3, 4], [5, 6, 7, 8]]);
		expect(sliceSpy).toHaveBeenCalledTimes(2);
	});

	it('isolates async message hooks under enabled immediate admission and queued admission without double-copying', async () => {
		const admission = createMessageAdmission({ perConnectionConcurrent: 1, maxQueue: 2 });
		const ws = fakeSocket();
		const scratch = createScratchBuffer(16);
		const sliceSpy = vi.spyOn(ArrayBuffer.prototype, 'slice');
		const releaseFirst = deferred();
		const firstEntered = deferred();
		const seen = [];

		const hook = async (_ws, ctx) => {
			expect(ctx.data).toBeInstanceOf(ArrayBuffer);
			expect(ctx.data).not.toBe(scratch.buffer);
			if (seen.length === 0) {
				firstEntered.resolve();
				await releaseFirst.promise;
			} else {
				await Promise.resolve();
				await delay(5);
			}
			seen.push([...new Uint8Array(ctx.data).subarray(0, 4)]);
		};

		// Immediate admission (decision.ok === true)
		scratch.writeBytes([11, 22, 33, 44]);
		const first = runAdmittedMessageHook(admission, hook, ws, { data: scratch.buffer, isBinary: true }, vi.fn());
		scratch.clobber(0xcc);
		await firstEntered.promise;

		// Queued admission (decision.ok === null)
		scratch.writeBytes([55, 66, 77, 88]);
		const second = runAdmittedMessageHook(admission, hook, ws, { data: scratch.buffer, isBinary: true }, vi.fn());
		scratch.clobber(0xdd);

		releaseFirst.resolve();
		await Promise.all([first, second]);

		expect(seen).toEqual([[11, 22, 33, 44], [55, 66, 77, 88]]);
		// Exactly 1 copy per admitted frame (zero double-copy on the queued path).
		expect(sliceSpy).toHaveBeenCalledTimes(2);
	});

	it('skips copying when no message hook is mounted or when admission rejects the frame', async () => {
		const scratch = createScratchBuffer(16);
		const sliceSpy = vi.spyOn(ArrayBuffer.prototype, 'slice');
		const ws = fakeSocket();

		// Unmounted hook: 0 copies.
		const disabled = createMessageAdmission(undefined);
		expect(runAdmittedMessageHook(disabled, undefined, ws, { data: scratch.buffer }, vi.fn())).toBeUndefined();
		expect(sliceSpy).not.toHaveBeenCalled();

		// Rate-limited frame: 1 copy for the admitted frame, 0 copies for the rejected frame.
		const strict = createMessageAdmission({ perConnectionRate: 1, rateWindowMs: 60_000 }, () => 0);
		const overloads = [];
		const first = runAdmittedMessageHook(strict, () => {}, ws, { data: scratch.buffer }, (_w, d) => overloads.push(d));
		const second = runAdmittedMessageHook(strict, () => {}, ws, { data: scratch.buffer }, (_w, d) => overloads.push(d));
		expect(second).toBeUndefined();
		expect(overloads).toHaveLength(1);
		expect(sliceSpy).toHaveBeenCalledTimes(1);
		await first;
	});

	it('isolates async close hooks from scratch buffer mutation and skips copy when no close hook is registered', async () => {
		const scratch = createScratchBuffer(32);
		const sliceSpy = vi.spyOn(ArrayBuffer.prototype, 'slice');

		// No close hook -> zero copy.
		scratch.writeText('unused-reason');
		runCloseHook({}, fakeSocket(), { code: 1000, message: scratch.buffer });
		expect(sliceSpy).not.toHaveBeenCalled();

		// Async close hook awaiting microtask + timer sees its own original close reason.
		const done = deferred();
		let observed = null;
		const len = scratch.writeText('going-away-4001');
		const reasonSlice = scratch.buffer.slice(0, len);
		// Reuse a dedicated scratch buffer of exact close-reason length so decoding is exact.
		const closeScratch = new ArrayBuffer(len);
		new Uint8Array(closeScratch).set(new Uint8Array(reasonSlice));

		sliceSpy.mockClear();
		runCloseHook({
			async close(_ws, ctx) {
				expect(ctx.message).toBeInstanceOf(ArrayBuffer);
				expect(ctx.message).not.toBe(closeScratch);
				await Promise.resolve();
				await delay(5);
				observed = decoder.decode(ctx.message);
				done.resolve();
			}
		}, fakeSocket(), { code: 4001, message: closeScratch });

		// Immediately clobber the native scratch buffer after synchronous close() return.
		new Uint8Array(closeScratch).fill(0x58);

		await done.promise;
		expect(observed).toBe('going-away-4001');
		expect(sliceSpy).toHaveBeenCalledTimes(1);

		// Zero-byte close reason avoids ArrayBuffer.prototype.slice.
		sliceSpy.mockClear();
		const emptyDone = deferred();
		const emptyReason = new ArrayBuffer(0);
		runCloseHook({
			async close(_ws, ctx) {
				await Promise.resolve();
				expect(ctx.message).toBeInstanceOf(ArrayBuffer);
				expect(ctx.message).not.toBe(emptyReason);
				expect(ctx.message.byteLength).toBe(0);
				emptyDone.resolve();
			}
		}, fakeSocket(), { code: 1000, message: emptyReason });
		await emptyDone.promise;
		expect(sliceSpy).not.toHaveBeenCalled();
	});

	it('runCloseHook reads handlers.close once, skips copy on non-function exports, and preserves caller context', async () => {
		const sliceSpy = vi.spyOn(ArrayBuffer.prototype, 'slice');
		const events = [];
		setOperationalEventSink((record) => { events.push(record); });

		// 1. Single-read getter for handlers.close + receiver binding + caller context unmutated.
		let getterReads = 0;
		let observedThis = null;
		let observedCtx = null;
		const reasonBytes = encoder.encode('single-read-close');
		const origScratch = new ArrayBuffer(reasonBytes.byteLength);
		new Uint8Array(origScratch).set(reasonBytes);
		const platform = { id: 'p-1' };
		const subscriptions = new Set(['room:a']);
		const callerContext = {
			code: 4002,
			message: origScratch,
			leave: false,
			platform,
			subscriptions
		};
		const holder = {
			get close() {
				getterReads++;
				return function onClose(_ws, ctx) {
					observedThis = this;
					observedCtx = ctx;
				};
			}
		};
		runCloseHook(holder, fakeSocket(), callerContext);
		new Uint8Array(origScratch).fill(0x5a);

		expect(getterReads).toBe(1);
		expect(observedThis).toBe(holder);
		expect(observedCtx).not.toBe(callerContext);
		expect(callerContext.message).toBe(origScratch);
		expect(observedCtx.code).toBe(4002);
		expect(observedCtx.leave).toBe(false);
		expect(observedCtx.platform).toBe(platform);
		expect(observedCtx.subscriptions).toBe(subscriptions);
		expect(decoder.decode(observedCtx.message)).toBe('single-read-close');
		expect(sliceSpy).toHaveBeenCalledTimes(1);
		expect(events).toEqual([]);

		// 2. Non-function handlers.close skips buffer copy and reports the TypeError.
		sliceSpy.mockClear();
		let badGetterReads = 0;
		const badHandlers = {
			get close() {
				badGetterReads++;
				return 123;
			}
		};
		runCloseHook(badHandlers, fakeSocket(), { code: 1000, message: new Uint8Array([1, 2, 3]).buffer });
		expect(badGetterReads).toBe(1);
		expect(sliceSpy).not.toHaveBeenCalled();
		expect(events.filter((e) => e.event === 'ws.close-hook.threw')).toHaveLength(1);
	});

	it('releases concurrency permits when retainedHookContext throws on immediate or queued admission', async () => {
		const admission = createMessageAdmission({ perConnectionConcurrent: 1, maxQueue: 2 });
		const ws = fakeSocket();

		// Build a context whose `data` getter succeeds once (for contextBytes) and throws on copy.
		const makeThrowingContext = () => {
			let reads = 0;
			return {
				get data() {
					reads++;
					if (reads === 1) return { byteLength: 4 };
					throw new Error('data getter boom');
				}
			};
		};

		// 1. Immediate admission branch (decision.ok === true): releases permit synchronously.
		expect(() => runAdmittedMessageHook(admission, () => {}, ws, makeThrowingContext(), vi.fn()))
			.toThrow('data getter boom');
		expect(admission.active).toBe(0);
		expect(admission.queued).toBe(0);

		// 2. Queued admission branch (decision.ok === null): releases permit when queued entry drains.
		const hold = deferred();
		const started = deferred();
		let trailingRan = false;
		const first = runAdmittedMessageHook(admission, async () => {
			started.resolve();
			await hold.promise;
		}, ws, { data: new Uint8Array([1]).buffer }, vi.fn());
		await started.promise;
		expect(admission.active).toBe(1);

		expect(() => runAdmittedMessageHook(admission, () => {}, ws, makeThrowingContext(), vi.fn()))
			.toThrow('data getter boom');

		// Queue another valid frame behind the failed one to verify the queue drains cleanly.
		const trailing = runAdmittedMessageHook(admission, () => {
			trailingRan = true;
		}, ws, { data: new Uint8Array([2]).buffer }, vi.fn());

		hold.resolve();
		await Promise.all([first, trailing]);
		await Promise.resolve();

		expect(trailingRan).toBe(true);
		expect(admission.active).toBe(0);
		expect(admission.queued).toBe(0);
	});
});

describe('built production handler.js message/close buffer isolation and zero-copy ingress', () => {
	it('copies transient buffers on all user message/close hook paths while keeping 0x03 ingress zero-copy', async () => {
		expect(buildFixtureOnce('default')).toBe(true);
		const builtDir = path.join(ROOT, 'test/fixture/build');
		const configMod = await import(pathToFileURL(path.join(builtDir, 'handler/config.js')).href);
		const ingressMod = await import(pathToFileURL(path.join(builtDir, 'handler/ingress.js')).href);
		const hookBoundaryMod = await import(pathToFileURL(path.join(builtDir, 'utils/hook-boundary.js')).href);

		let capturedBehavior = null;
		const origWs = configMod.app.ws.bind(configMod.app);
		configMod.app.ws = (pattern, behavior) => {
			capturedBehavior = behavior;
			return origWs(pattern, behavior);
		};
		await import(pathToFileURL(path.join(builtDir, 'handler.js')).href);
		expect(capturedBehavior).not.toBeNull();

		const ud = {
			[WS_PLATFORM]: {
				requestId: 'req-transient',
				publish: vi.fn()
			},
			[WS_SESSION_ID]: 'sess-transient',
			[WS_SUBSCRIPTIONS]: new Set(),
			[WS_STATS]: { openedAt: 0, messagesIn: 0, messagesOut: 0, bytesIn: 0, bytesOut: 0 },
			[WS_CAPS]: new Set([ingressMod.WIRE_INGRESS_CAP])
		};
		const ws = fakeSocket(ud);

		// 1. Internal 0x03 binary ingress remains strictly zero-copy over the incoming ArrayBuffer.
		let decodedBufferRef = null;
		const kind = 'transient.zerocopy.probe:1';
		ingressMod.registerIngress(kind, {
			decode(payload) {
				decodedBufferRef = payload.buffer;
				return payload[0];
			},
			route() {}
		});
		expect(ingressMod.bindIngress(ud, ws, 17, kind)).toBe(true);

		const wireFrame = buildBinaryFrame(1, 17, 1, new Uint8Array([0x42]));
		const ingressBuf = wireFrame.buffer.slice(wireFrame.byteOffset, wireFrame.byteOffset + wireFrame.byteLength);
		const sliceSpy = vi.spyOn(ArrayBuffer.prototype, 'slice');

		const ingressResult = capturedBehavior.message(ws, ingressBuf, true);
		expect(ingressResult).toBeUndefined();
		expect(decodedBufferRef).toBe(ingressBuf);
		expect(sliceSpy).not.toHaveBeenCalled();

		// 2. All user app-message hook paths isolate transient scratch ArrayBuffers across await.
		const received = [];
		hookBoundaryMod.createOpenContext({
			async message(_ws, ctx) {
				await Promise.resolve();
				await delay(5);
				received.push({
					isBinary: ctx.isBinary,
					bytes: ctx.isBinary ? [...new Uint8Array(ctx.data)] : decoder.decode(ctx.data)
				});
			}
		}, ud[WS_PLATFORM], ws);

		// 2a. Non-0x03 binary frame
		const binScratch = new ArrayBuffer(4);
		new Uint8Array(binScratch).set([0x01, 0xaa, 0xbb, 0xcc]);
		const pBin = capturedBehavior.message(ws, binScratch, true);
		new Uint8Array(binScratch).fill(0xff);

		// 2b. Non-control text frame
		const textBytes = encoder.encode('{"topic":"room","data":"alpha"}');
		const textScratch = new ArrayBuffer(textBytes.byteLength);
		new Uint8Array(textScratch).set(textBytes);
		const pText = capturedBehavior.message(ws, textScratch, false);
		new Uint8Array(textScratch).fill(0x58);

		// 2c. Malformed control-shaped text frame
		const malformedBytes = encoder.encode('{"type":bad-json');
		const malformedScratch = new ArrayBuffer(malformedBytes.byteLength);
		new Uint8Array(malformedScratch).set(malformedBytes);
		const pMalformed = capturedBehavior.message(ws, malformedScratch, false);
		new Uint8Array(malformedScratch).fill(0x59);

		// 2d. Unclaimed control-shaped JSON frame
		const customBytes = encoder.encode('{"type":"app-custom","n":9}');
		const customScratch = new ArrayBuffer(customBytes.byteLength);
		new Uint8Array(customScratch).set(customBytes);
		const pCustom = capturedBehavior.message(ws, customScratch, false);
		new Uint8Array(customScratch).fill(0x5a);

		await Promise.all([pBin, pText, pMalformed, pCustom]);
		expect(received).toEqual([
			{ isBinary: true, bytes: [0x01, 0xaa, 0xbb, 0xcc] },
			{ isBinary: false, bytes: '{"topic":"room","data":"alpha"}' },
			{ isBinary: false, bytes: '{"type":bad-json' },
			{ isBinary: false, bytes: '{"type":"app-custom","n":9}' }
		]);
		expect(sliceSpy).toHaveBeenCalledTimes(4);

		// 3. Built handler.js close() copies non-empty close reason once for wsModule.close.
		sliceSpy.mockClear();
		const closeReasonBytes = encoder.encode('bye-production');
		const closeScratch = new ArrayBuffer(closeReasonBytes.byteLength);
		new Uint8Array(closeScratch).set(closeReasonBytes);
		capturedBehavior.close(ws, 1000, closeScratch);
		new Uint8Array(closeScratch).fill(0x5a);
		expect(sliceSpy).toHaveBeenCalledTimes(1);
	}, 180_000);
});

describeUWS('real uWebSockets.js concurrent async hooks', () => {
	for (const [label, messageAdmission] of [
		['messageAdmission disabled', undefined],
		['messageAdmission enabled', { perConnectionConcurrent: 4, globalConcurrent: 16, maxQueue: 64 }]
	]) {
		it(`preserves per-frame bytes and close reasons across concurrent connections (${label})`, async () => {
			const { createTestServer } = await import('../src/testing.js');
			const { WebSocket } = await import('ws');

			const clientCount = 4;
			const framesPerClient = 12;
			const payloadSize = 4096;
			const receivedMessages = [];
			const receivedCloses = [];

			activeServer = await createTestServer({
				...(messageAdmission ? { messageAdmission } : {}),
				handler: {
					async message(_ws, { data, isBinary }) {
						// Yield across a real timer so uWS processes subsequent frames from
						// other connections into its reused native receive scratch buffer.
						await delay(10);
						if (isBinary) {
							const bytes = new Uint8Array(data);
							const clientId = bytes[0];
							const seq = bytes[1];
							const fill = bytes[2];
							let intact = bytes.byteLength === payloadSize;
							for (let i = 3; i < bytes.byteLength; i++) {
								if (bytes[i] !== fill) {
									intact = false;
									break;
								}
							}
							receivedMessages.push({ kind: 'binary', clientId, seq, intact });
						} else {
							const text = decoder.decode(data);
							const parsed = JSON.parse(text);
							const expectedPad = String(parsed.clientId).repeat(payloadSize - 128);
							receivedMessages.push({
								kind: 'text',
								clientId: parsed.clientId,
								seq: parsed.seq,
								intact: parsed.pad === expectedPad
							});
						}
					},
					async close(_ws, { code, message }) {
						await delay(10);
						receivedCloses.push({ code, reason: decoder.decode(message) });
					}
				}
			});

			const sockets = await Promise.all(Array.from({ length: clientCount }, async () => {
				const ws = new WebSocket(activeServer.wsUrl);
				activeClients.push(ws);
				await new Promise((resolve, reject) => {
					ws.once('open', resolve);
					ws.once('error', reject);
				});
				return ws;
			}));

			// Burst distinct binary and text payloads concurrently across all clients.
			for (let seq = 0; seq < framesPerClient; seq++) {
				for (let clientId = 0; clientId < clientCount; clientId++) {
					if (seq % 2 === 0) {
						const buf = Buffer.allocUnsafe(payloadSize);
						const fill = ((clientId + 1) * 37 + seq) & 0xff;
						buf[0] = clientId;
						buf[1] = seq;
						buf[2] = fill;
						buf.fill(fill, 3);
						sockets[clientId].send(buf);
					} else {
						const pad = String(clientId).repeat(payloadSize - 128);
						sockets[clientId].send(JSON.stringify({ topic: 'echo', clientId, seq, pad }));
					}
				}
			}

			const expectedTotal = clientCount * framesPerClient;
			await vi.waitFor(() => {
				expect(receivedMessages).toHaveLength(expectedTotal);
			}, { timeout: 5000 });

			expect(receivedMessages.every((m) => m.intact)).toBe(true);
			for (let clientId = 0; clientId < clientCount; clientId++) {
				const seqs = receivedMessages
					.filter((m) => m.clientId === clientId)
					.map((m) => m.seq)
					.sort((a, b) => a - b);
				expect(seqs).toEqual(Array.from({ length: framesPerClient }, (_, i) => i));
			}

			// Close all connections simultaneously with distinct close reasons.
			for (let clientId = 0; clientId < clientCount; clientId++) {
				sockets[clientId].close(4000 + clientId, `client-close-reason-${clientId}`);
			}

			await vi.waitFor(() => {
				expect(receivedCloses).toHaveLength(clientCount);
			}, { timeout: 5000 });

			const sortedCloses = [...receivedCloses].sort((a, b) => a.code - b.code);
			expect(sortedCloses).toEqual(Array.from({ length: clientCount }, (_, clientId) => ({
				code: 4000 + clientId,
				reason: `client-close-reason-${clientId}`
			})));
		});
	}
});
