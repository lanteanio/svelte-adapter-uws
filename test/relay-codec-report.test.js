// The relay codec failure reporter: one event per codec and failure kind per
// interval, a counted summary when the interval ends, and the connection count
// taken only for the frame that is reported.

import { describe, expect, it } from 'vitest';
import { createRelayCodecReporter, RELAY_CODEC_REPORT_INTERVAL_MS } from '../src/runtime/utils/relay-codec-report.js';

function harness() {
	let clock = 0;
	const timers = [];
	const events = [];
	const report = createRelayCodecReporter({
		monotonicNow: () => clock,
		setTimer: (fn, ms) => { const t = { fn, at: clock + ms }; timers.push(t); return t; },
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
