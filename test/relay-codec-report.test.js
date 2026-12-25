// The relay codec failure reporter: one event per codec and failure kind per
// interval, a counted summary when the interval ends, and the connection count
// taken only for the frame that is reported.

import { describe, expect, it } from 'vitest';
import { hasUWS } from './helpers/real-runtime.js';
import { resetRuntimeEnv, setRuntimeEnv } from '../src/runtime/runtime.js';
import { createRelayCodecReporter, RELAY_CODEC_REPORT_INTERVAL_MS } from '../src/runtime/utils/relay-codec-report.js';

function harness() {
	let clock = 0;
	const timers = [];
	const events = [];
	const report = createRelayCodecReporter({
		monotonicNow: () => clock,
		setTimer: (fn, ms) => { const t = { fn, at: clock + ms }; timers.push(t); return t; },
		clearTimer: (t) => { const i = timers.indexOf(t); if (i !== -1) timers.splice(i, 1); },
		emit: (attributes) => events.push(attributes)
	});
	const advance = (ms) => {
		clock += ms;
		for (const t of timers.splice(0)) {
			if (t.at <= clock) t.fn();
			else timers.push(t);
		}
	};
	return { report, events, advance };
}

describe('relay codec failure reporting', () => {
	it('reports the first failure, counts the rest of the interval, and summarizes them', () => {
		const { report, events, advance } = harness();
		let counted = 0;
		const count = () => { counted++; return 3; };
		expect(report('cap:1', 'encode-threw', 'room', count)).toBe(true);
		for (let i = 0; i < 59; i++) {
			advance(16);
			expect(report('cap:1', 'encode-threw', 'room', count)).toBe(false);
		}
		expect(counted).toBe(1);
		expect(events).toEqual([{ failure: 'encode-threw', capability: 'cap:1', topic: 'room', connections: 3, repeated: 0 }]);
		advance(RELAY_CODEC_REPORT_INTERVAL_MS);
		expect(events.at(-1)).toEqual({ failure: 'encode-threw', capability: 'cap:1', topic: null, connections: null, repeated: 59 });
		// The next failure after the interval is reported at once again.
		expect(report('cap:1', 'encode-threw', 'room', count)).toBe(true);
		expect(events).toHaveLength(3);
	});

	it('keeps codecs and failure kinds apart, and emits no summary for a lone failure', () => {
		const { report, events, advance } = harness();
		expect(report('cap:1', 'encode-threw', 'a', () => 1)).toBe(true);
		expect(report('cap:1', 'invalid-payload', 'a', () => 1)).toBe(true);
		expect(report('cap:2', 'encode-threw', 'b', () => 2)).toBe(true);
		advance(RELAY_CODEC_REPORT_INTERVAL_MS);
		expect(events.map((e) => [e.capability, e.failure, e.repeated])).toEqual([
			['cap:1', 'encode-threw', 0], ['cap:1', 'invalid-payload', 0], ['cap:2', 'encode-threw', 0]
		]);
	});
});

describe('relay codec failure reporting on a closing server', () => {
	it('still summarizes a codec that newer ones pushed out of the table', () => {
		const { report, events, advance } = harness();
		for (let i = 0; i < 1025; i++) {
			for (let n = 0; n < 2; n++) report('cap:' + i, 'encode-threw', 'room', () => 1);
		}
		advance(RELAY_CODEC_REPORT_INTERVAL_MS);
		expect(events).toHaveLength(2050);
		expect(events.filter((event) => event.capability === 'cap:0').map((event) => event.repeated)).toEqual([0, 1]);
	});

	it('does not schedule a summary if the first event disposes the reporter', () => {
		const callbacks = [];
		const events = [];
		let cleared = 0;
		const report = createRelayCodecReporter({
			monotonicNow: () => 0,
			setTimer: callback => { callbacks.push(callback); return callback; },
			clearTimer: () => { cleared++; },
			emit: event => { events.push(event); report.dispose(); }
		});
		expect(report('cap:1', 'encode-threw', 'room', () => 1)).toBe(true);
		expect(events).toHaveLength(1);
		expect(callbacks).toEqual([]);
		expect(report('cap:1', 'encode-threw', 'room', () => 1)).toBe(false);
		report.dispose();
		expect(cleared).toBe(0);
	});

	it.each([false, true])('dispose suppresses an already queued callback (clearTimer supplied: %s)', supplied => {
		const callbacks = [];
		const events = [];
		let counted = 0;
		let cleared = 0;
		const report = createRelayCodecReporter({
			monotonicNow: () => 0,
			setTimer: callback => { callbacks.push(callback); return callback; },
			clearTimer: supplied ? () => { cleared++; } : undefined,
			emit: event => events.push(event)
		});
		const count = () => { counted++; return 1; };
		expect(report('cap:1', 'encode-threw', 'room', count)).toBe(true);
		expect(report('cap:1', 'encode-threw', 'room', count)).toBe(false);
		expect(callbacks).toHaveLength(1);
		report.dispose();
		report.dispose();
		callbacks[0]();
		expect(events).toEqual([{ failure: 'encode-threw', capability: 'cap:1', topic: 'room', connections: 1, repeated: 0 }]);
		expect(report('cap:1', 'encode-threw', 'room', count)).toBe(false);
		expect(counted).toBe(1);
		expect(cleared).toBe(supplied ? 1 : 0);
	});

	it('dispose cancels the pending summary and stops reporting', () => {
		const { report, events, advance } = harness();
		report('cap:1', 'encode-threw', 'room', () => 1);
		report('cap:1', 'encode-threw', 'room', () => 1);
		report.dispose();
		advance(RELAY_CODEC_REPORT_INTERVAL_MS);
		expect(report('cap:1', 'encode-threw', 'room', () => 1)).toBe(false);
		expect(events).toHaveLength(1);
	});

	(hasUWS ? it : it.skip)('createTestServer close() leaves no summary to emit later', async () => {
		// Real timers for everything but the reporter's interval, which the test
		// holds so it can fire whatever is still pending after close().
		const held = new Set();
		setRuntimeEnv({
			timers: {
				set: (fn, ms, ...a) => {
					if (ms !== RELAY_CODEC_REPORT_INTERVAL_MS) return setTimeout(fn, ms, ...a);
					const handle = { fn, unref() {} };
					held.add(handle);
					return handle;
				},
				clear: (handle) => { if (!held.delete(handle)) clearTimeout(handle); },
				setInterval: (fn, ms, ...a) => setInterval(fn, ms, ...a),
				clearInterval: (h) => clearInterval(h),
				setImmediate: (fn, ...a) => setImmediate(fn, ...a),
				clearImmediate: (h) => clearImmediate(h)
			}
		});
		const { setOperationalEventSink } = await import('../src/runtime/diagnostic.js');
		const events = [];
		setOperationalEventSink((record) => { if (record.event === 'relay.codec.failed') events.push(record.attributes); });
		try {
			const { createTestServer } = await import('../src/testing.js');
			const server = await createTestServer();
			const capability = 'relay.close:1';
			server.platform.registerWireCodec({ capability, schemaVersion: 1, encode() { throw new Error('cannot encode'); } });
			const { WebSocket } = await import('ws');
			const ws = new WebSocket(server.wsUrl);
			await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
			const frames = [];
			ws.on('message', (d) => { try { frames.push(JSON.parse(d.toString())); } catch { /* binary */ } });
			ws.send(JSON.stringify({ type: 'hello', caps: [capability] }));
			ws.send(JSON.stringify({ type: 'subscribe', topic: 'room', ref: 1 }));
			await expect.poll(() => frames.some((f) => f.type === 'subscribed'), { timeout: 3000 }).toBe(true);
			for (let i = 0; i < 2; i++) {
				server.platform.__relayReceive({
					kind: 'publish', topic: 'room', envelope: JSON.stringify({ topic: 'room', event: 'update', data: i }),
					seq: null, compress: false, capability, event: 'update', data: i
				});
			}
			expect(events.map((e) => e.repeated)).toEqual([0]);
			expect(held.size).toBe(1);
			ws.terminate();
			await server.close();
			for (const handle of [...held]) handle.fn();
			expect(events.map((e) => e.repeated)).toEqual([0]);
		} finally {
			setOperationalEventSink(null);
			resetRuntimeEnv();
		}
	});
});
