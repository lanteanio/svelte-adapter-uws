import { describe, it, expect, vi } from 'vitest';

vi.hoisted(() => {
	globalThis.WS_OPTIONS = {};
});
vi.mock('../src/runtime/ws-handler-bridge.js', () => ({ wsModule: {} }));
vi.mock('../src/runtime/handler/config.js', () => ({
	ALLOW_NON_ASCII_TOPICS: false,
	WS_COMPRESSION_ON: true,
	closeHookRegistered: false
}));
vi.mock('../src/runtime/manifest-bridge.js', () => ({
	base: '', appPath: '_app', prerendered: new Set(), routePatterns: []
}));

import {
	MIN_COMPRESS_TEXT_BYTES,
	MIN_COMPRESS_BINARY_BYTES,
	shouldCompressFrame
} from '../src/runtime/utils/ws-compress.js';
import { createDeliveryAuthorization } from '../src/runtime/utils/delivery-authorization.js';
import { captureTransportSend } from '../src/runtime/handler/delivery-authorization.js';
import { deliverStatefulWireBatch } from '../src/runtime/handler/wire-fanout.js';
import { sendSubscribedBatch } from '../src/runtime/handler/subscribe-hooks.js';
import { beginResumeCapture, flushResumeTopic } from '../src/runtime/handler/resume-buffer.js';
import { resumeBuffers } from '../src/runtime/handler/state.js';
import { WS_PLATFORM, WS_STATS, WS_SUBSCRIPTIONS } from '../src/runtime/utils.js';

describe('WebSocket permessage-deflate byte floors', () => {
	it('exports the expected text and binary byte thresholds', () => {
		expect(MIN_COMPRESS_TEXT_BYTES).toBe(256);
		expect(MIN_COMPRESS_BINARY_BYTES).toBe(512);
	});

	it('never enables compression when caller passed false', () => {
		expect(shouldCompressFrame(false, 'x'.repeat(2048), false)).toBe(false);
		expect(shouldCompressFrame(false, new Uint8Array(4096), true)).toBe(false);
	});

	it('enforces 256 UTF-8 byte floor on text frames including multi-byte characters', () => {
		expect(shouldCompressFrame(true, '', false)).toBe(false);
		expect(shouldCompressFrame(true, 'a'.repeat(255), false)).toBe(false);
		expect(shouldCompressFrame(true, 'a'.repeat(256), false)).toBe(true);
		expect(shouldCompressFrame(true, 'a'.repeat(1024), false)).toBe(true);

		// 3-byte UTF-8 character: 85 * 3 = 255 bytes (below floor), 86 * 3 = 258 bytes (above floor)
		expect(shouldCompressFrame(true, '\u20ac'.repeat(85), false)).toBe(false);
		expect(shouldCompressFrame(true, '\u20ac'.repeat(86), false)).toBe(true);

		// 4-byte UTF-8 surrogate pair: 63 * 4 = 252 bytes (< 256), 64 * 4 = 256 bytes (>= 256)
		expect(shouldCompressFrame(true, '\u{1f600}'.repeat(63), false)).toBe(false);
		expect(shouldCompressFrame(true, '\u{1f600}'.repeat(64), false)).toBe(true);
	});

	it('enforces 512 byte floor on binary views and ArrayBuffers', () => {
		expect(shouldCompressFrame(true, new Uint8Array(0), true)).toBe(false);
		expect(shouldCompressFrame(true, new Uint8Array(38), true)).toBe(false);
		expect(shouldCompressFrame(true, new Uint8Array(511), true)).toBe(false);
		expect(shouldCompressFrame(true, new Uint8Array(512), true)).toBe(true);
		expect(shouldCompressFrame(true, new ArrayBuffer(511), true)).toBe(false);
		expect(shouldCompressFrame(true, new ArrayBuffer(512), true)).toBe(true);

		const backing = new Uint8Array(1024);
		expect(shouldCompressFrame(true, backing.subarray(100, 611), true)).toBe(false);
		expect(shouldCompressFrame(true, backing.subarray(100, 612), true)).toBe(true);
	});

	it('suppresses tiny frame compression in createDeliveryAuthorization unarmed and armed paths', () => {
		const calls = [];
		const ws = {
			send(payload, binary, compress) {
				calls.push({ kind: 'send', binary, compress });
				return 1;
			},
			getBufferedAmount() { return 0; },
			getUserData() { return {}; }
		};
		const app = {
			numSubscribers() { return 1; },
			publish(topic, payload, binary, compress) {
				calls.push({ kind: 'publish', topic, binary, compress });
				return true;
			}
		};

		const gate = createDeliveryAuthorization();
		const smallText = JSON.stringify({ topic: 'room:1', event: 'ping', data: { ok: true } });
		const largeText = JSON.stringify({ topic: 'room:1', event: 'snap', data: 'z'.repeat(300) });
		const smallBin = new Uint8Array(38);
		const largeBin = new Uint8Array(600);

		gate.send(ws, smallText, false, true);
		gate.send(ws, largeText, false, true);
		gate.send(ws, smallBin, true, true);
		gate.send(ws, largeBin, true, true);
		gate.sendReplaceable(ws, smallText, true);
		gate.sendReplaceable(ws, largeText, true);
		gate.control(ws, smallText, true);
		gate.control(ws, largeText, true);
		gate.publish(app, new Set([ws]), 'room:1', smallText, false, true);
		gate.publish(app, new Set([ws]), 'room:1', largeText, false, true);
		gate.publish(app, new Set([ws]), 'room:1', smallBin, true, true);
		gate.publish(app, new Set([ws]), 'room:1', largeBin, true, true);

		expect(calls.map((c) => c.compress)).toEqual([
			false, true,
			false, true,
			false, true,
			false, true,
			false, true,
			false, true
		]);

		// Armed policy path through transmit()
		calls.length = 0;
		gate.configure(() => true);
		gate.send(ws, smallText, false, true, 'room:1');
		gate.send(ws, largeText, false, true, 'room:1');
		gate.send(ws, smallBin, true, true, 'room:1');
		gate.send(ws, largeBin, true, true, 'room:1');
		gate.reset();

		expect(calls.map((c) => c.compress)).toEqual([false, true, false, true]);
	});
});

describe('safe ws.cork() burst batching', () => {
	class MockNativeSocket {
		constructor(ud = {}) {
			this._ud = ud;
			this.corkDepth = 0;
			this.corkCalls = 0;
			this.sent = [];
			this.ended = [];
		}
		getUserData() { return this._ud; }
		getBufferedAmount() { return 0; }
		send(payload, binary, compress) {
			this.sent.push({ payload, binary, compress, corked: this.corkDepth > 0 });
			return 1;
		}
		cork(fn) {
			this.corkCalls++;
			this.corkDepth++;
			try { fn(); }
			finally { this.corkDepth--; }
		}
		end(code, reason) {
			this.ended.push({ code, reason, corked: this.corkDepth > 0 });
		}
	}

	it('corks sendSubscribedBatch writes while running topicEpoch outside cork', () => {
		const epochCorkDepths = [];
		const ud = { [WS_STATS]: { bytesIn: 0, bytesOut: 0, msgsIn: 0, msgsOut: 0 } };
		const ws = new MockNativeSocket(ud);
		captureTransportSend(ws);
		ud[WS_PLATFORM] = {
			topicEpoch() {
				epochCorkDepths.push(ws.corkDepth);
				return 7;
			}
		};

		sendSubscribedBatch(ws, ['room:a', 'room:b', 'room:c'], 42);
		expect(ws.corkCalls).toBe(1);
		expect(epochCorkDepths).toEqual([0, 0, 0]);
		expect(ws.sent).toHaveLength(3);
		expect(ws.sent.every((entry) => entry.corked)).toBe(true);
		expect(JSON.parse(ws.sent[0].payload)).toEqual({ type: 'subscribed', topic: 'room:a', ref: 42, epoch: 7 });
	});

	it('corks deliverStatefulWireBatch JSON fallback while running getEnvelope outside cork', () => {
		const ws = new MockNativeSocket({ [WS_STATS]: { bytesIn: 0, bytesOut: 0, msgsIn: 0, msgsOut: 0 } });
		captureTransportSend(ws);
		const envelopeCorkDepths = [];
		const datas = [{ a: 1 }, { a: 2 }, { a: 3 }];
		const wire = {
			capability: 'test:codec',
			encode: () => new Uint8Array([1, 2, 3])
		};
		deliverStatefulWireBatch({
			wire,
			event: 'tick',
			datas,
			envelopes: [],
			getEnvelope: (i) => {
				envelopeCorkDepths.push(ws.corkDepth);
				return JSON.stringify({ topic: 'room:1', event: 'tick', data: datas[i] });
			},
			native: true,
			seqs: [1, 2, 3],
			epoch: 1,
			excludes: null,
			includedCount: 3,
			state: {},
			ws,
			ud: ws.getUserData(),
			topic: 'room:1',
			ensureId: () => -1,
			poison: () => {},
			compress: false,
			counters: { closedWsAborts: 0 }
		});

		expect(ws.corkCalls).toBe(1);
		expect(envelopeCorkDepths).toEqual([0, 0, 0]);
		expect(ws.sent).toHaveLength(3);
		expect(ws.sent.every((entry) => entry.corked)).toBe(true);
	});

	it('corks multi-frame flushResumeTopic replay drains and keeps recovery close outside cork', () => {
		const subs = new Set(['room:r']);
		const stats = () => ({ bytesIn: 0, bytesOut: 0, msgsIn: 0, msgsOut: 0 });
		const ws = new MockNativeSocket({ [WS_SUBSCRIPTIONS]: subs, [WS_STATS]: stats() });
		captureTransportSend(ws);

		const handle = beginResumeCapture(['room:r'], ws);
		const topicBuf = handle.entries[0].buffer;
		topicBuf.frames.push(
			{ seq: 11, envelope: '{"topic":"room:r","event":"m","data":1}', compress: false },
			{ seq: 12, envelope: '{"topic":"room:r","event":"m","data":2}', compress: false }
		);

		try {
			const closed = flushResumeTopic(handle, 'room:r', 10);
			expect(closed).toBe(false);
			expect(ws.corkCalls).toBe(1);
			expect(ws.sent).toHaveLength(2);
			expect(ws.sent.every((entry) => entry.corked)).toBe(true);
		} finally {
			resumeBuffers.delete('room:r');
		}

		// When delivery is refused and recovery close fires, end() stays outside cork.
		const wsRefuse = new MockNativeSocket({ [WS_SUBSCRIPTIONS]: subs, [WS_STATS]: stats() });
		const origSend = MockNativeSocket.prototype.send;
		const spy = vi.spyOn(MockNativeSocket.prototype, 'send').mockReturnValue(2);
		try {
			const handle2 = beginResumeCapture(['room:r2'], wsRefuse);
			handle2.entries[0].buffer.frames.push(
				{ seq: 21, envelope: '{"topic":"room:r2","event":"m","data":1}', compress: false },
				{ seq: 22, envelope: '{"topic":"room:r2","event":"m","data":2}', compress: false }
			);
			const closed2 = flushResumeTopic(handle2, 'room:r2', 20);
			expect(closed2).toBe(true);
			expect(wsRefuse.ended).toHaveLength(1);
			expect(wsRefuse.ended[0].corked).toBe(false);
		} finally {
			spy.mockRestore();
			MockNativeSocket.prototype.send = origSend;
			resumeBuffers.delete('room:r2');
		}
	});

	it('handles throwing cork without optional io.counters and skips cork after overflow close', () => {
		class ThrowingCorkSocket extends MockNativeSocket {
			cork() { throw new Error('closed'); }
		}
		const wsThrow = new ThrowingCorkSocket({});
		captureTransportSend(new MockNativeSocket({}));
		expect(() => deliverStatefulWireBatch({
			wire: { capability: 'test:codec', encode: () => new Uint8Array([1]) },
			event: 'tick',
			datas: [{ a: 1 }, { a: 2 }],
			envelopes: ['{"a":1}', '{"a":2}'],
			native: true,
			seqs: [1, 2],
			epoch: 1,
			excludes: null,
			includedCount: 2,
			state: {},
			ws: wsThrow,
			ud: wsThrow.getUserData(),
			topic: 'room:1',
			ensureId: () => -1,
			poison: () => {},
			compress: false
		})).not.toThrow();

		const subs = new Set(['room:ovf']);
		const wsClosed = new MockNativeSocket({ [WS_SUBSCRIPTIONS]: subs });
		const origSend = MockNativeSocket.prototype.send;
		const spy = vi.spyOn(MockNativeSocket.prototype, 'send').mockImplementation(() => { throw new Error('closed'); });
		try {
			const handle = beginResumeCapture(['room:ovf'], wsClosed);
			handle.entries[0].buffer.overflow = true;
			handle.entries[0].buffer.frames.push(
				{ seq: 1, envelope: '{"a":1}', compress: false },
				{ seq: 2, envelope: '{"a":2}', compress: false }
			);
			expect(flushResumeTopic(handle, 'room:ovf', 0)).toBe(true);
			expect(wsClosed.corkCalls).toBe(0);
		} finally {
			spy.mockRestore();
			MockNativeSocket.prototype.send = origSend;
			resumeBuffers.delete('room:ovf');
		}
	});
});
