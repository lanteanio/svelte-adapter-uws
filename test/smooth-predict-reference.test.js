// The local predictor takes its motion peak from a monotonic queue that
// catches up only when a correction needs the full motion window. Which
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

function compareStep(ref, cut, id, state, mono, at) {
	const a = ref.ack(id, state, mono);
	const b = cut.ack(id, state, mono);
	same(a?.divergence, b?.divergence, at + ' divergence');
	same(a?.sentMono, b?.sentMono, at + ' sentMono');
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
	return a;
}

function runSpeedSequence(samples, { apply, initial = { x: 0, y: 0 }, ackOffset = () => ({ x: 0, y: 0 }) } = {}) {
	const options = {
		apply: apply ?? ((s, c) => ({ x: s.x + c.dx, y: s.y + c.dy })),
		initial,
		smoothTimeMs: 100,
		snapSpeedPerSec: 'auto'
	};
	const ref = createReference(options);
	const cut = createPredictor(options);
	let mono = 1000;
	// Anchor command so the first real sample has a valid positive gap.
	const anchorCmd = { dx: 0, dy: 0 };
	const anchorId = ref.command(anchorCmd, mono);
	same(cut.command(anchorCmd, mono), anchorId, 'anchor id');
	compareStep(ref, cut, anchorId, { x: ref.predicted.x, y: ref.predicted.y }, mono, 'anchor');
	let judged = 0;
	for (let i = 0; i < samples.length; i++) {
		const [dx, dy, gap, explicitOffset] = samples[i];
		const at = 'speed sample ' + i + ' (' + String(dx) + ', ' + String(dy) + ', ' + String(gap) + ')';
		mono += gap;
		const cmd = { dx, dy };
		const id = ref.command(cmd, mono);
		same(cut.command(cmd, mono), id, at + ' id');
		const offset = explicitOffset ?? ackOffset(ref.predicted, dx, dy, gap, i);
		const state = {
			x: Object.is(offset.x, 0) ? ref.predicted.x : ref.predicted.x + offset.x,
			y: Object.is(offset.y, 0) ? ref.predicted.y : ref.predicted.y + offset.y
		};
		const a = compareStep(ref, cut, id, state, mono, at);
		if (a && a.divergence > 0) judged++;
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

describe('repeated and extreme motion against the whole-window reference', () => {
	it('matches repeated motion, component changes, and window expiry near snap boundaries', () => {
		const options = {
			apply: (s, c) => ({ x: s.x + c.dx, y: s.y + c.dy }),
			initial: { x: 0, y: 0 },
			smoothTimeMs: 100,
			snapSpeedPerSec: 'auto'
		};
		const ref = createReference(options);
		const cut = createPredictor(options);
		let mono = 1000;
		const step = (dx, dy, gap, offsetX, expectSnap = null) => {
			mono += gap;
			const cmd = { dx, dy };
			const id = ref.command(cmd, mono);
			same(cut.command(cmd, mono), id, `cmd (${dx},${dy},${gap})`);
			const state = { x: ref.predicted.x + offsetX, y: ref.predicted.y };
			compareStep(ref, cut, id, state, mono, `ack (${dx},${dy},${gap},${offsetX})`);
			if (expectSnap !== null) expect(cut.correcting).toBe(!expectSnap);
		};
		// Anchor + initial interval so speedSeq reaches 2 before probing boundaries.
		step(0, 0, 0, 0);
		step(2, 3, 16, 0);
		// Regime 1: [2,3,16] -> T1 = 8 * sqrt(13)/16 * 100 = 180.28.
		// Probe snap first (keeps errorOffset === 0), then ease, then snap to clear errorOffset.
		step(2, 3, 16, 185, true);
		step(2, 3, 16, 175, false);
		step(2, 3, 16, 400, true);
		// Regime 2: [4,3,16] -> T2 = 8 * 5/16 * 100 = 250.
		step(4, 3, 16, 255, true);
		step(4, 3, 16, 245, false);
		step(4, 3, 16, 600, true);
		// Regime 3: [4,5,16] -> T3 = 8 * sqrt(41)/16 * 100 = 320.16.
		step(4, 5, 16, 325, true);
		step(4, 5, 16, 315, false);
		step(4, 5, 16, 800, true);
		// Regime 4: slower [4,5,17] -> T4 = 8 * sqrt(41)/17 * 100 = 301.32.
		// Fill 30 slots at gap 17 (peak from gap 16 is still live in the 32-slot window):
		for (let k = 0; k < 30; k++) step(4, 5, 17, 0);
		// Slot 31 at gap 17: 315 is between T4 (301.32) and T3 (320.16), so it MUST ease via catchUpPeak().
		step(4, 5, 17, 315, false);
		// The previous offset still contributes 315 * 0.83. Adding 54 puts
		// this correction at 315.45, between the limits. It must snap on
		// slot 32 itself, the first interval without the gap-16 peak.
		step(4, 5, 17, 54, true);
		// Post-expiry: 315 > T4 (301.32) MUST now snap, while 295 < T4 MUST still ease.
		step(4, 5, 17, 315, true);
		step(4, 5, 17, 295, false);
	});

	it('matches signed-zero and subnormal motion without coordinate washout', () => {
		// Full +0 -> -0 -> +0 transition on both axes with zero ack washout before non-zero offsets.
		const negZeroSamples = [
			[0, 0, 16, { x: 0, y: 0 }],
			[-0, 0, 16, { x: 0, y: 0 }],
			[0, -0, 16, { x: 0, y: 0 }],
			[0, 0, 16, { x: 0, y: 0 }],
			[-0, -0, 16, { x: 2, y: 0 }],
			[0, 0, 16, { x: 0, y: 2 }]
		];
		const negZeroJudged = runSpeedSequence(negZeroSamples, {
			apply: (s, c) => ({ x: Object.is(c.dx, -0) ? -0 : s.x + c.dx, y: Object.is(c.dy, -0) ? -0 : s.y + c.dy })
		});
		expect(negZeroJudged).toBeGreaterThanOrEqual(2);

		// Subnormal steps near 0 with gap 1 keep vx = Number.MIN_VALUE into vx * vx.
		const subnormalSamples = [
			[Number.MIN_VALUE, Number.MIN_VALUE, 1, { x: 0, y: 0 }],
			[Number.MIN_VALUE, Number.MIN_VALUE, 1, { x: 0, y: 0 }],
			[Number.MIN_VALUE, Number.MIN_VALUE, 1, { x: 2, y: 0 }]
		];
		expect(runSpeedSequence(subnormalSamples)).toBeGreaterThanOrEqual(1);
	});

	it('matches finite extreme and non-finite motion mixed with a populated finite window', () => {
		for (const extreme of [
			[2 ** 511, 0, 1],
			[2 ** 512, 0, 1],
			[2 ** 511 * Math.SQRT2, 2 ** 511 * Math.SQRT2, 1],
			[Infinity, 0, 16],
			[NaN, 0, 16]
		]) {
			// Populate 2 finite speed intervals first, inject the extreme/non-finite
			// sample, then reset back to a finite coordinate and verify isPlacement
			// still agrees with the reference window.
			const options = {
				apply: (s, c) => (c.reset ? { x: c.dx, y: c.dy } : { x: s.x + c.dx, y: s.y + c.dy }),
				initial: { x: 0, y: 0 },
				smoothTimeMs: 100,
				snapSpeedPerSec: 'auto'
			};
			const ref = createReference(options);
			const cut = createPredictor(options);
			let mono = 1000;
			const steps = [
				[{ dx: 0, dy: 0 }, 0, { x: 0, y: 0 }],
				[{ dx: 2, dy: 0 }, 16, { x: 2, y: 0 }],
				[{ dx: 2, dy: 0 }, 16, { x: 4, y: 0 }],
				[{ dx: extreme[0], dy: extreme[1] }, extreme[2], { x: 4, y: 0 }],
				[{ dx: 6, dy: 0, reset: true }, 16, { x: 150, y: 0 }],
				[{ dx: 2, dy: 0 }, 16, { x: 152 + 80, y: 0 }]
			];
			let judged = 0;
			for (let i = 0; i < steps.length; i++) {
				const [cmd, gap, state] = steps[i];
				mono += gap;
				const id = ref.command(cmd, mono);
				same(cut.command(cmd, mono), id, String(extreme) + ' step ' + i + ' id');
				const a = compareStep(ref, cut, id, state, mono, String(extreme) + ' step ' + i);
				if (a && a.divergence > 0) judged++;
			}
			expect(judged).toBeGreaterThanOrEqual(2);
		}
	});
});
