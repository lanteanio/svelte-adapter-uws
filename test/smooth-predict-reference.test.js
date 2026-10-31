// The local predictor takes its motion peak from a monotonic queue that
// catches up on new intervals only when a judged correction asks for it. Which
// corrections snap, and everything else it exposes, must stay exactly what the
// whole-window scan in test/fixtures/smooth-reference/predict.js decides: this
// drives both through the same seeded operations, edge values included, and
// compares every observable with Object.is after every step.

import { describe, it, expect } from 'vitest';
import { createPredictor } from '../src/plugins/smooth/predict.js';
import { createPredictor as createReference } from './fixtures/smooth-reference/predict.js';

function xorshift(seed) {
	let s = seed;
	return () => {
		s ^= s << 13;
		s ^= s >>> 17;
		s ^= s << 5;
		return s >>> 0;
	};
}

const CEILINGS = [undefined, 0, 'auto', 100, 3000, 1e-160, -5, NaN, Infinity, 1e300];
const DURATIONS = [100, 37, 1e-100, 0, -50, NaN, Infinity, 1e200];
const DX_SETS = [
	[0, 0, 1, -1, 2, 64, 128, -128],
	[1e155, -1e155, 1e154, 3, 0],
	[NaN, Infinity, -Infinity, 1, 2, 0],
	[16, 16, 16, 16, 15.999999999999998, 16.000000000000004],
	'ramp',
	'continuous'
];
const MONO_STARTS = [1000, 1e15, 2 ** 53 - 1e4, -1e6];
const GAPS = [0, 0.5, 1, 0.9999999999999999, 16, 16, 16, 16, 16.4, 33, 100, 100.0000001, 101, -3, NaN];
const OFFSETS = [0, 0, 2, -2, 100, 1000, 5000, 1e6, 0.5];
// The steady regime: tick-like gaps and corrections spread over the range
// where the motion limit, not an edge value, decides between easing and a snap.
const STEADY_GAPS = [16, 16, 16, 17, 15, 0, 33];
const STEPS = 400;

// expect() only on a mismatch: the loop runs hundreds of thousands of steps.
function same(actual, expected, where) {
	if (!Object.is(actual, expected)) expect(actual, where).toBe(expected);
}

function run(ceiling, duration, set, mono0, seed, steady) {
	const rnd = xorshift(seed);
	const pick = (a) => a[rnd() % a.length];
	const options = { apply: (s, c) => ({ x: s.x + c.dx, y: s.y + c.dy }), initial: { x: 0, y: 0 }, smoothTimeMs: duration, snapSpeedPerSec: ceiling, windowCap: 64 };
	const ref = createReference(options);
	const cut = createPredictor(options);
	const where = JSON.stringify({ ceiling, duration, set, mono0 });
	let mono = mono0;
	let id = 0;
	let ramp = 300;
	let judged = 0;
	for (let step = 0; step < STEPS; step++) {
		const at = where + ' step ' + step;
		const r = rnd() % 100;
		if (r < 62) {
			mono += pick(steady ? STEADY_GAPS : GAPS);
			let dx;
			if (DX_SETS[set] === 'continuous') dx = (rnd() % 1000000) / 10000;
			else if (DX_SETS[set] === 'ramp') {
				// Mostly decelerating, so the peak keeps leaving the window.
				ramp = rnd() % 50 === 0 ? 300 + (rnd() % 200) : ramp * 0.93;
				dx = rnd() % 3 === 0 ? ramp : ramp - 1e-9;
			} else dx = pick(DX_SETS[set]);
			const cmd = { dx, dy: pick([0, 0, 1, -1, 4, 0.1]) };
			id = ref.command(cmd, mono);
			same(cut.command(cmd, mono), id, at);
		} else if (r < 96) {
			const ack = id - (rnd() % 4);
			const offset = steady ? (rnd() % 8000) - 4000 : pick(OFFSETS);
			const state = { x: ref.predicted.x + offset, y: ref.predicted.y + (rnd() % 3) };
			const a = ref.ack(ack, state, mono);
			const b = cut.ack(ack, state, mono);
			if (a && a.divergence > 1) judged++;
			same(a?.divergence, b?.divergence, at + ' divergence');
			same(a?.sentMono, b?.sentMono, at + ' sentMono');
		} else if (r === 96) {
			ref.reset();
			cut.reset();
		} else if (r === 97) {
			const state = { x: rnd() % 500, y: 0 };
			ref.sync(state, id);
			cut.sync(state, id);
		} else if (r === 98) {
			const state = { x: rnd() % 500, y: 0 };
			same(cut.rebase(state), ref.rebase(state), at);
		} else {
			mono += pick([10, 4000]);
			same(cut.checkOverflow(mono), ref.checkOverflow(mono), at);
		}
		for (const key of ['correcting', 'windowSize', 'overflowed', 'lastAckedId', 'lastDivergence']) {
			same(cut[key], ref[key], at + ' ' + key);
		}
		same(cut.predicted?.x, ref.predicted?.x, at + ' predicted.x');
		same(cut.predicted?.y, ref.predicted?.y, at + ' predicted.y');
		const outRef = {};
		const outCut = {};
		same(cut.renderInto(outCut, mono), ref.renderInto(outRef, mono), at + ' moving');
		same(outCut.x, outRef.x, at + ' render.x');
		same(outCut.y, outRef.y, at + ' render.y');
	}
	return judged;
}

describe('the local predictor against the whole-window reference', () => {
	for (const ceiling of CEILINGS) {
		it('matches every observable with snapSpeedPerSec ' + String(ceiling), () => {
			let judged = 0;
			let seed = 0x51a7e ^ CEILINGS.indexOf(ceiling) * 7919;
			for (const duration of DURATIONS)
				for (let set = 0; set < DX_SETS.length; set++)
					for (const mono0 of MONO_STARTS)
						for (const steady of [false, true]) judged += run(ceiling, duration, set, mono0, (seed = (seed * 48271) % 0x7fffffff || 1), steady);
			// The comparison means something only if corrections were judged.
			expect(judged).toBeGreaterThan(1000);
		});
	}
});
