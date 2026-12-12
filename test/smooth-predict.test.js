import { describe, it, expect } from 'vitest';
import { createPredictor } from '../src/plugins/smooth/predict.js';
import { createSharedRandom } from '../src/plugins/smooth/random.js';
import { createSeededRng } from '../src/sim.js';

// The predictor is pure: every time reading is a caller-supplied monotonic
// millisecond argument, so nothing here needs fake timers.

/** Pure positional apply: the canonical correctly-written command handler. */
function moveApply(s, c) {
	return { x: s.x + c.dx, y: s.y + c.dy };
}

const out = { x: 0, y: 0 };

describe('createPredictor - zero-divergence path', () => {
	it('keeps command ids and send times when single acknowledgements give way to a replay tail', () => {
		const p = createPredictor({ apply: moveApply, initial: { x: 0, y: 0 } });
		for (let i = 1; i <= 40; i++) {
			const sent = i * 16;
			const id = p.command({ dx: 1, dy: 0 }, sent);
			expect(p.ack(id, { x: i, y: 0 }, sent + 1)).toEqual({ divergence: 0, sentMono: sent });
			expect(p.windowSize).toBe(0);
		}
		const first = p.command({ dx: 2, dy: 1 }, 660);
		const second = p.command({ dx: 4, dy: 2 }, 676);
		const third = p.command({ dx: 8, dy: 4 }, 692);
		expect(p.ack(first - 1, { x: 0, y: 0 }, 693)).toBeNull();
		expect(p.ack(first, { x: 50, y: 1 }, 694).sentMono).toBe(660);
		expect(p.predicted).toEqual({ x: 62, y: 7 });
		expect(p.windowSize).toBe(2);

		p.sync({ x: 57, y: 3 }, second, third);
		expect(p.predicted).toEqual({ x: 65, y: 7 });
		expect(p.windowSize).toBe(1);
		expect(p.ack(third, p.predicted, 710)).toEqual({ divergence: 0, sentMono: 692 });
		expect(p.windowSize).toBe(0);
	});

	it('in-order acks matching the prediction leave it unchanged and drain the window', () => {
		const p = createPredictor({ apply: moveApply, initial: { x: 0, y: 0 } });
		let server = { x: 0, y: 0 };
		const cmds = [
			{ dx: 1, dy: 0 },
			{ dx: 0, dy: 2 },
			{ dx: -3, dy: 1 },
			{ dx: 5, dy: 5 }
		];
		const ids = cmds.map((c, i) => p.command(c, 100 + i * 16));
		expect(ids).toEqual([1, 2, 3, 4]);
		expect(p.predicted).toEqual({ x: 3, y: 8 });
		expect(p.windowSize).toBe(4);

		for (let i = 0; i < cmds.length; i++) {
			server = moveApply(server, cmds[i]);
			const beforeAck = p.predicted;
			const r = p.ack(ids[i], server, 200 + i * 16);
			expect(r.divergence).toBe(0);
			expect(r.sentMono).toBe(100 + i * 16);
			// The replayed prediction equals the old one: nothing visible.
			expect(p.predicted).toEqual(beforeAck);
			expect(p.base).toBe(server);
			expect(p.renderInto(out, 200 + i * 16)).toBe(false);
			expect(out).toEqual({ x: p.predicted.x, y: p.predicted.y });
		}
		expect(p.windowSize).toBe(0);
		expect(p.lastAckedId).toBe(4);
		expect(p.predicted).toEqual(server);
	});
});

describe('createPredictor - misprediction and correction', () => {
	it('an above-threshold divergence snaps the simulation and eases the pixels', () => {
		const p = createPredictor({ apply: moveApply, initial: { x: 0, y: 0 }, smoothTimeMs: 100 });
		p.command({ dx: 10, dy: 0 }, 100);
		expect(p.predicted).toEqual({ x: 10, y: 0 });
		// The server disagrees: the command moved nothing.
		const r = p.ack(1, { x: 0, y: 0 }, 1000);
		expect(r.divergence).toBe(10);
		// Simulation truth snapped immediately - the next replay never builds
		// on the stale prediction.
		expect(p.predicted).toEqual({ x: 0, y: 0 });
		// The rendered position is continuous at ack time: still at the OLD
		// rendered point.
		expect(p.renderInto(out, 1000)).toBe(true);
		expect(out.x).toBeCloseTo(10);
		expect(out.y).toBeCloseTo(0);
		// Linear decay: halfway through smoothTimeMs half the offset remains.
		expect(p.renderInto(out, 1050)).toBe(true);
		expect(out.x).toBeCloseTo(5);
		expect(p.renderInto(out, 1075)).toBe(true);
		expect(out.x).toBeCloseTo(2.5);
		// At smoothTimeMs the correction has fully landed and decay reports done.
		expect(p.renderInto(out, 1100)).toBe(false);
		expect(out.x).toBe(0);
		expect(p.renderInto(out, 9999)).toBe(false);
		expect(out.x).toBe(0);
	});

	it('a re-correction during decay stays continuous from the rendered point', () => {
		const p = createPredictor({ apply: moveApply, initial: { x: 0, y: 0 }, smoothTimeMs: 100 });
		p.command({ dx: 10, dy: 0 }, 0);
		p.command({ dx: 0, dy: 0 }, 10);
		p.ack(1, { x: 0, y: 0 }, 1000); // renders at 10, decaying toward 0
		p.renderInto(out, 1050); // halfway: rendered x = 5
		const renderedBefore = out.x;
		// Second misprediction: the server says command 2 moved to x 20.
		p.ack(2, { x: 20, y: 0 }, 1050);
		expect(p.predicted).toEqual({ x: 20, y: 0 });
		// The new offset spans from the previously RENDERED point, not from
		// the stale prediction - no visual jump at the moment of correction.
		p.renderInto(out, 1050);
		expect(out.x).toBeCloseTo(renderedBefore);
	});

	it('sub-threshold divergence snaps silently with no decay', () => {
		const p = createPredictor({ apply: moveApply, initial: { x: 0, y: 0 }, errorThreshold: 1 });
		p.command({ dx: 10, dy: 0 }, 100);
		const r = p.ack(1, { x: 9.5, y: 0 }, 200);
		expect(r.divergence).toBeCloseTo(0.5);
		expect(p.predicted).toEqual({ x: 9.5, y: 0 });
		expect(p.renderInto(out, 200)).toBe(false);
		expect(out.x).toBe(9.5);
	});

	it('a correction after a blackout-sized ack gap snaps the pixels instead of smearing', () => {
		const p = createPredictor({ apply: moveApply, initial: { x: 0, y: 0 }, smoothTimeMs: 100, snapGapMs: 500 });
		// A prior ack establishes the cadence, so the next gap is measured from a
		// real point rather than treated as the unknowable first ack.
		p.command({ dx: 1, dy: 0 }, 0);
		p.ack(1, { x: 1, y: 0 }, 200); // in sync; lastAck at 200
		// The tab backgrounds: the local entity keeps predicting far ahead while
		// the server, never reached, holds it at x=1. Commands spaced past the
		// tick cadence so no render sweep is armed (isolates the offset path).
		p.command({ dx: 50, dy: 0 }, 1400);
		expect(p.predicted).toEqual({ x: 51, y: 0 });
		// The ack lands 1200ms after the previous one: a blackout, not a lag error.
		const r = p.ack(2, { x: 1, y: 0 }, 1400);
		expect(r.divergence).toBeCloseTo(50);
		// Simulation snaps to authority as always...
		expect(p.predicted).toEqual({ x: 1, y: 0 });
		// ...and so do the pixels - no decaying offset dragging the avatar across
		// 50 units. renderInto is settled immediately at the authoritative point.
		expect(p.renderInto(out, 1400)).toBe(false);
		expect(out.x).toBe(1);
		expect(out.y).toBe(0);
		// And no lingering smear a frame later.
		expect(p.renderInto(out, 1450)).toBe(false);
		expect(out.x).toBe(1);
	});

	it('the same correction within a normal ack gap still eases - the gap triggers the snap, not the magnitude', () => {
		const p = createPredictor({ apply: moveApply, initial: { x: 0, y: 0 }, smoothTimeMs: 100, snapGapMs: 500 });
		p.command({ dx: 1, dy: 0 }, 0);
		p.ack(1, { x: 1, y: 0 }, 200); // lastAck at 200
		// Same 50-unit correction, but the ack lands only 200ms later: an ordinary
		// lag correction, below snapGapMs. Commands spaced past the sweep cadence.
		p.command({ dx: 50, dy: 0 }, 400);
		const r = p.ack(2, { x: 1, y: 0 }, 400);
		expect(r.divergence).toBeCloseTo(50);
		expect(p.predicted).toEqual({ x: 1, y: 0 });
		// Eased: the rendered point stays continuous at the OLD prediction and
		// decays, exactly as before this hardening.
		expect(p.renderInto(out, 400)).toBe(true);
		expect(out.x).toBeCloseTo(51);
	});

	it('a blackout snap at tick cadence clears the render sweep - no residual undershoot', () => {
		const p = createPredictor({ apply: moveApply, initial: { x: 0, y: 0 }, smoothTimeMs: 100, snapGapMs: 500 });
		p.command({ dx: 1, dy: 0 }, 0);
		p.ack(1, { x: 1, y: 0 }, 16); // in sync; lastAck at 16

		// Commands continue at ~16ms tick cadence through a server blackout (no
		// acks arrive), so a render sweep is armed and still fresh when the
		// connection resumes.
		let mono = 16;
		let id = 1;
		for (let i = 0; i < 40; i++) {
			mono += 16;
			id = p.command({ dx: 5, dy: 0 }, mono);
		}
		// The server, never reached, held the entity at x=1: the ack lands ~640ms
		// after the previous one (a blackout) with a large correction.
		const r = p.ack(id, { x: 1, y: 0 }, mono);
		expect(r.divergence).toBeCloseTo(200);
		expect(p.predicted).toEqual({ x: 1, y: 0 });
		// The snap cleared the sweep as well as the offset, so the render is
		// settled at authority with no one-tick undershoot dragging behind (the
		// old sweep-left-armed path would report motion still pending here).
		expect(p.renderInto(out, mono)).toBe(false);
		expect(out.x).toBe(1);
	});

	it('honors a computeError override', () => {
		// A metric that never reports divergence: even a gross positional
		// disagreement snaps silently.
		const silent = createPredictor({
			apply: moveApply,
			initial: { x: 0, y: 0 },
			computeError: () => 0
		});
		silent.command({ dx: 100, dy: 0 }, 0);
		const r = silent.ack(1, { x: 0, y: 0 }, 10);
		expect(r.divergence).toBe(0);
		expect(silent.renderInto(out, 10)).toBe(false);
		expect(out.x).toBe(0);

		// A custom-field metric reports through the ack result.
		const hp = createPredictor({
			apply: (s, c) => ({ hp: s.hp + c.d }),
			initial: { hp: 100 },
			computeError: (a, b) => Math.abs(b.hp - a.hp)
		});
		hp.command({ d: -10 }, 0);
		expect(hp.ack(1, { hp: 50 }, 10).divergence).toBe(40);
	});

	it('non-positional states never set a visual offset', () => {
		const p = createPredictor({
			apply: (s, c) => ({ hp: s.hp + c.d }),
			initial: { hp: 100 },
			computeError: (a, b) => Math.abs(b.hp - a.hp),
			smoothTimeMs: 100
		});
		p.command({ d: -10 }, 0);
		const r = p.ack(1, { hp: 50 }, 10);
		expect(r.divergence).toBe(40); // above the default threshold
		// No x/y to ease: no decay pending, the scratch reads NaN.
		expect(p.renderInto(out, 10)).toBe(false);
		expect(Number.isNaN(out.x)).toBe(true);
		expect(Number.isNaN(out.y)).toBe(true);
	});

	it('a flagged correction on a null or primitive state snaps without throwing', () => {
		const p = createPredictor({
			apply: () => null,
			initial: null,
			computeError: () => 99,
			smoothTimeMs: 100
		});
		p.command({}, 0);
		let r;
		expect(() => {
			r = p.ack(1, null, 10);
		}).not.toThrow();
		expect(r.divergence).toBe(99);
		expect(p.renderInto(out, 10)).toBe(false);
	});

	it('smoothTimeMs 0 corrects instantly with no decay frames', () => {
		const p = createPredictor({ apply: moveApply, initial: { x: 0, y: 0 }, smoothTimeMs: 0 });
		p.command({ dx: 10, dy: 0 }, 100);
		const r = p.ack(1, { x: 0, y: 0 }, 200);
		expect(r.divergence).toBe(10);
		expect(p.predicted).toEqual({ x: 0, y: 0 });
		expect(p.renderInto(out, 200)).toBe(false);
		expect(out.x).toBe(0);
	});
});

describe('createPredictor - apply context', () => {
	it('firstTime is true exactly once per command across arbitrarily many replays', () => {
		const counts = new Map();
		const p = createPredictor({
			apply: (s, c, ctx) => {
				if (ctx.firstTime) counts.set(c.n, (counts.get(c.n) || 0) + 1);
				return { x: s.x + 1, y: 0 };
			},
			initial: { x: 0, y: 0 }
		});
		for (let n = 1; n <= 5; n++) p.command({ n }, n * 16);
		// Each ack replays the surviving tail; the tail commands are not first-time.
		p.ack(1, { x: 1, y: 0 }, 100);
		p.ack(2, { x: 2, y: 0 }, 116);
		p.ack(3, { x: 3, y: 0 }, 132);
		expect([...counts.values()]).toEqual([1, 1, 1, 1, 1]);
		expect(counts.size).toBe(5);
	});

	it('rng draws are id-seeded: initial prediction and replay agree exactly', () => {
		const p = createPredictor({
			apply: (s, c, ctx) => ({ x: s.x + ctx.rng.float(), y: 0 }),
			initial: { x: 0, y: 0 }
		});
		// The draw for command id N equals a shared generator reseeded to N.
		const ref = createSharedRandom();
		ref.reseed(1);
		const draw1 = ref.float();
		ref.reseed(2);
		const draw2 = ref.float();

		p.command({}, 0);
		expect(p.predicted.x).toBe(draw1);
		p.command({}, 16);
		expect(p.predicted.x).toBe(draw1 + draw2);

		// Replaying command 2 on the authoritative state redraws the SAME
		// value, so a correct apply converges bit-for-bit.
		const r = p.ack(1, { x: draw1, y: 0 }, 100);
		expect(r.divergence).toBe(0);
		expect(p.predicted.x).toBe(draw1 + draw2);
	});
});

describe('createPredictor - ack idempotency and sentMono', () => {
	it('duplicate and lower-id acks return null and change nothing', () => {
		const p = createPredictor({ apply: moveApply, initial: { x: 0, y: 0 } });
		p.command({ dx: 1, dy: 0 }, 0);
		p.command({ dx: 1, dy: 0 }, 16);
		p.command({ dx: 1, dy: 0 }, 32);
		expect(p.ack(2, { x: 2, y: 0 }, 100)).not.toBe(null);
		const snapshot = p.predicted;
		expect(p.ack(2, { x: 2, y: 0 }, 110)).toBe(null); // duplicate
		expect(p.ack(1, { x: 1, y: 0 }, 120)).toBe(null); // stale
		expect(p.predicted).toBe(snapshot);
		expect(p.windowSize).toBe(1);
		expect(p.lastAckedId).toBe(2);
	});

	it('out-of-order acks: a lower id after a higher one is ignored', () => {
		const p = createPredictor({ apply: moveApply, initial: { x: 0, y: 0 } });
		for (let i = 0; i < 5; i++) p.command({ dx: 1, dy: 0 }, i * 16);
		expect(p.ack(5, { x: 5, y: 0 }, 100)).not.toBe(null);
		expect(p.ack(3, { x: 3, y: 0 }, 110)).toBe(null);
		expect(p.predicted).toEqual({ x: 5, y: 0 });
		expect(p.base).toEqual({ x: 5, y: 0 });
	});

	it('non-numeric ack ids are rejected', () => {
		const p = createPredictor({ apply: moveApply, initial: { x: 0, y: 0 } });
		p.command({ dx: 1, dy: 0 }, 0);
		expect(p.ack('1', { x: 1, y: 0 }, 10)).toBe(null);
		expect(p.ack(undefined, { x: 1, y: 0 }, 10)).toBe(null);
		expect(p.lastAckedId).toBe(0);
	});

	it('ack returns the acknowledged command\'s own sentMono', () => {
		const p = createPredictor({ apply: moveApply, initial: { x: 0, y: 0 } });
		p.command({ dx: 1, dy: 0 }, 100);
		p.command({ dx: 1, dy: 0 }, 200);
		p.command({ dx: 1, dy: 0 }, 300);
		// Acking 2 drops 1 and 2; the sample is command 2's send time, not 1's.
		expect(p.ack(2, { x: 2, y: 0 }, 400).sentMono).toBe(200);
		expect(p.ack(3, { x: 3, y: 0 }, 500).sentMono).toBe(300);
	});

	it('ack of an id that was never windowed reports sentMono undefined', () => {
		const p = createPredictor({ apply: moveApply, initial: { x: 0, y: 0 } });
		p.command({ dx: 1, dy: 0 }, 0);
		p.command({ dx: 1, dy: 0 }, 16);
		p.command({ dx: 1, dy: 0 }, 32);
		p.reset(); // window gone, ids preserved
		const id = p.command({ dx: 1, dy: 0 }, 48);
		expect(id).toBe(4);
		// Command 3 is from before the reset: it is not in the window, but its
		// id is above the watermark so the rebase still happens.
		const r = p.ack(3, { x: 7, y: 0 }, 100);
		expect(r.sentMono).toBeUndefined();
		expect(p.windowSize).toBe(1); // command 4 survives and replays
		expect(p.predicted).toEqual({ x: 8, y: 0 });
	});
});

describe('createPredictor - overflow', () => {
	it('exceeding windowCap kills prediction; the next ack re-engages it', () => {
		const p = createPredictor({ apply: moveApply, initial: { x: 0, y: 0 }, windowCap: 3 });
		expect(p.command({ dx: 1, dy: 0 }, 0)).toBe(1);
		expect(p.command({ dx: 1, dy: 0 }, 16)).toBe(2);
		expect(p.command({ dx: 1, dy: 0 }, 32)).toBe(3);
		expect(p.overflowed).toBe(false);
		// The window is full: the next command kills prediction.
		expect(p.command({ dx: 1, dy: 0 }, 48)).toBe(4);
		expect(p.overflowed).toBe(true);
		expect(p.windowSize).toBe(0);
		expect(p.predicted).toBe(p.base);
		// Ids keep increasing during overflow, but nothing predicts.
		expect(p.command({ dx: 1, dy: 0 }, 64)).toBe(5);
		expect(p.predicted).toBe(p.base);
		expect(p.windowSize).toBe(0);
		// The next acknowledgement snaps to the authoritative state with no
		// easing - the dropped window means there is nothing to be continuous
		// with - and prediction resumes.
		const server = { x: 5, y: 0 };
		const r = p.ack(5, server, 100);
		expect(r).toEqual({ divergence: 0, sentMono: undefined });
		expect(p.overflowed).toBe(false);
		expect(p.predicted).toBe(server);
		expect(p.renderInto(out, 100)).toBe(false);
		expect(out.x).toBe(5);
		p.command({ dx: 2, dy: 0 }, 116);
		expect(p.predicted).toEqual({ x: 7, y: 0 });
		expect(p.windowSize).toBe(1);
	});

	it('checkOverflow kills a window past its age bound without a new command', () => {
		const p = createPredictor({ apply: moveApply, initial: { x: 0, y: 0 }, windowMaxAgeMs: 1000 });
		p.command({ dx: 1, dy: 0 }, 0);
		expect(p.checkOverflow(500)).toBe(false);
		expect(p.checkOverflow(1000)).toBe(false); // bound is strict
		expect(p.checkOverflow(1001)).toBe(true);
		expect(p.overflowed).toBe(true);
		expect(p.windowSize).toBe(0);
		expect(p.predicted).toBe(p.base);
		// Repeated checks stay killed.
		expect(p.checkOverflow(2000)).toBe(true);
	});

	it('a stale oldest entry kills prediction on the next command too', () => {
		const p = createPredictor({ apply: moveApply, initial: { x: 0, y: 0 }, windowMaxAgeMs: 1000 });
		p.command({ dx: 1, dy: 0 }, 0);
		const id = p.command({ dx: 1, dy: 0 }, 2000);
		expect(id).toBe(2);
		expect(p.overflowed).toBe(true);
		expect(p.windowSize).toBe(0);
		// During overflow ids still advance and prediction stays dead.
		expect(p.command({ dx: 1, dy: 0 }, 2016)).toBe(3);
		expect(p.predicted).toBe(p.base);
	});

	it('checkOverflow with an empty window never kills', () => {
		const p = createPredictor({ apply: moveApply, initial: { x: 0, y: 0 }, windowMaxAgeMs: 10 });
		expect(p.checkOverflow(1_000_000)).toBe(false);
		expect(p.overflowed).toBe(false);
	});
});

describe('createPredictor - sync and reset', () => {
	it('sync rebases state and watermark, clears window, offset, and overflow', () => {
		const p = createPredictor({ apply: moveApply, initial: { x: 0, y: 0 }, windowCap: 2, smoothTimeMs: 100 });
		p.command({ dx: 10, dy: 0 }, 0);
		p.ack(1, { x: 0, y: 0 }, 10); // sets a decaying offset
		p.command({ dx: 1, dy: 0 }, 20);
		p.command({ dx: 1, dy: 0 }, 30);
		p.command({ dx: 1, dy: 0 }, 40); // kills: cap 2 exceeded
		expect(p.overflowed).toBe(true);

		const server = { x: 42, y: 7 };
		p.sync(server, 9);
		expect(p.predicted).toBe(server);
		expect(p.base).toBe(server);
		// The adopted watermark is clamped into this predictor's own issued
		// id space (ids 1-4 so far): a server entity that outlived a previous
		// view reports a foreign watermark that must never gate this stream.
		expect(p.lastAckedId).toBe(4);
		expect(p.windowSize).toBe(0);
		expect(p.overflowed).toBe(false);
		expect(p.renderInto(out, 50)).toBe(false);
		expect(out).toEqual({ x: 42, y: 7 });
		// Ids this predictor never issued cannot acknowledge its commands.
		expect(p.ack(9, server, 60)).toBe(null);
		// Its own next command reconciles normally.
		const next = p.command({ dx: 1, dy: 0 }, 60);
		expect(next).toBe(5);
		expect(p.ack(next, { x: 43, y: 7 }, 70)).not.toBe(null);
		expect(p.predicted).toEqual({ x: 43, y: 7 });
	});

	it('sync without a numeric watermark resets it to zero', () => {
		const p = createPredictor({ apply: moveApply, initial: { x: 0, y: 0 } });
		p.command({ dx: 1, dy: 0 }, 0);
		p.ack(1, { x: 1, y: 0 }, 10);
		p.sync({ x: 0, y: 0 });
		expect(p.lastAckedId).toBe(0);
		p.sync({ x: 0, y: 0 }, -3);
		expect(p.lastAckedId).toBe(0);
	});

	it('reset forgets state and window but never reuses ids', () => {
		const initial = { x: 0, y: 0 };
		const p = createPredictor({ apply: moveApply, initial });
		expect(p.command({ dx: 1, dy: 0 }, 0)).toBe(1);
		expect(p.command({ dx: 1, dy: 0 }, 16)).toBe(2);
		p.reset();
		expect(p.predicted).toBe(initial);
		expect(p.base).toBe(initial);
		expect(p.windowSize).toBe(0);
		expect(p.lastAckedId).toBe(0);
		expect(p.command({ dx: 1, dy: 0 }, 32)).toBe(3);
		const replacement = { x: 9, y: 9 };
		p.reset(replacement);
		expect(p.predicted).toBe(replacement);
		expect(p.command({ dx: 1, dy: 0 }, 48)).toBe(4);
	});

	for (const [name, rebase] of [
		['sync', (p) => p.sync({ x: 0, y: 0 }, 0)],
		['reset', (p) => p.reset()]
	]) {
		it(name + ' forgets the motion peak even when its ring slot was not overwritten', () => {
			const p = createPredictor({ apply: moveApply, initial: { x: 0, y: 0 }, smoothTimeMs: 100 });
			let mono = 1000;
			// Two slow measured intervals, then one fast one in the third slot.
			for (const dx of [2, 2, 2, 160]) p.command({ dx, dy: 0 }, (mono += 16));
			expect(p.ack(4, { x: 166, y: 0 }, mono).divergence).toBe(0);
			rebase(p);
			// Two stationary intervals refill only the first two slots.
			let id = 0;
			for (let i = 0; i < 3; i++) id = p.command({ dx: 0, dy: 0 }, (mono += 16));
			// Far beyond eight times the stationary motion, well inside the old fast peak.
			p.ack(id, { x: 500, y: 0 }, mono);
			expect(p.correcting).toBe(false);
			expect(p.renderInto(out, mono)).toBe(false);
			expect(out).toEqual({ x: 500, y: 0 });
		});
	}

	// Issue one command per dx, 16 ms apart. With `judgeEach` every command but
	// the last is acknowledged with a 3 px correction, so the motion peak is
	// asked for after every interval instead of once at the end.
	function drive(p, dxs, judgeEach, mono = 1000) {
		let id = 0;
		for (let i = 0; i < dxs.length; i++) {
			id = p.command({ dx: dxs[i], dy: 0 }, (mono += 16));
			if (judgeEach && i < dxs.length - 1) p.ack(id, { x: p.predicted.x + 3, y: 0 }, mono);
		}
		return { id, mono };
	}
	const JUDGING = [
		['judged once', false],
		['judged on every acknowledgement', true]
	];

	// The first command measures nothing; every later one records an interval
	// into the 32-slot window, the first into slot 0. Each case expires a fast
	// interval (dx 160) and acks a correction of 2000 px, which only the
	// remaining slower motion (dx 80: 5 px/ms, so 8x across smoothTimeMs allows
	// 4000 px) can keep easing.
	for (const [where, dxs] of [
		['the first slot', [0, 0, 160, ...new Array(30).fill(0), 80, 0]],
		['the slot just written', [0, 160, ...new Array(31).fill(0), 80]],
		['the last slot', [0, 160, ...new Array(30).fill(0), 80, 0]]
	]) {
		for (const [judging, judgeEach] of JUDGING) {
			it('finds the remaining motion peak in ' + where + ' once the fastest interval expires, ' + judging, () => {
				const p = createPredictor({ apply: moveApply, initial: { x: 0, y: 0 }, smoothTimeMs: 100 });
				const { id, mono } = drive(p, dxs, judgeEach);
				p.ack(id, { x: p.predicted.x + 2000, y: 0 }, mono);
				expect(p.correcting).toBe(true);
			});
		}
	}

	for (const [judging, judgeEach] of JUDGING) {
		it('stops honouring a fast interval once it left the window, ' + judging, () => {
			const p = createPredictor({ apply: moveApply, initial: { x: 0, y: 0 }, smoothTimeMs: 100 });
			// 32 slow intervals after the fast one push it out; 2 px per 16 ms
			// allows 100 px, the expired fast motion would have allowed 8000.
			const { id, mono } = drive(p, [0, 160, ...new Array(32).fill(2)], judgeEach);
			const state = { x: p.predicted.x + 500, y: 0 };
			p.ack(id, state, mono);
			expect(p.correcting).toBe(false);
			p.renderInto(out, mono);
			expect(out).toEqual(state);
		});

		it('hands the peak to the next slower interval as each one leaves the window, ' + judging, () => {
			// Intervals 160, 80, then stationary. 6000 px eases only while the
			// 160 is in the window (8000 allowed), 3000 px only while the 80 is
			// (4000 allowed), and once both left any correction is a placement.
			const dxs = [0, 160, 80, ...new Array(32).fill(0)];
			const correcting = (commands, offset) => {
				const p = createPredictor({ apply: moveApply, initial: { x: 0, y: 0 }, smoothTimeMs: 100 });
				const { id, mono } = drive(p, dxs.slice(0, commands), judgeEach);
				p.ack(id, { x: p.predicted.x + offset, y: 0 }, mono);
				return p.correcting;
			};
			expect(correcting(33, 6000)).toBe(true);
			expect(correcting(34, 6000)).toBe(false);
			expect(correcting(34, 3000)).toBe(true);
			expect(correcting(35, 3000)).toBe(false);
			expect(correcting(35, 2)).toBe(false);
		});

		it('keeps the motion peak while a slot holding an equal interval is overwritten, ' + judging, () => {
			const p = createPredictor({ apply: moveApply, initial: { x: 0, y: 0 }, smoothTimeMs: 100 });
			// Identical fast intervals wrap the ring and overwrite the slot of an
			// equal peak, which must leave that peak in force.
			const { id, mono } = drive(p, new Array(40).fill(16), judgeEach);
			// 1 px/ms; eight times that across smoothTimeMs allows 800 px.
			p.ack(id, { x: p.predicted.x + 700, y: 0 }, mono);
			expect(p.correcting).toBe(true);
		});
	}

	// A predictor whose motion window reports every element read, so a case
	// can count the reads its decisions cost.
	function countingPredictor() {
		const counter = { reads: 0 };
		const Native = globalThis.Float64Array;
		globalThis.Float64Array = /** @type {any} */ (function (n) {
			return new Proxy(new Native(n), {
				get(target, key) {
					if (typeof key === 'string' && /^\d+$/.test(key)) counter.reads++;
					const value = Reflect.get(target, key);
					return typeof value === 'function' ? value.bind(target) : value;
				}
			});
		});
		try {
			return { p: createPredictor({ apply: moveApply, initial: { x: 0, y: 0 }, smoothTimeMs: 100 }), counter };
		} finally {
			globalThis.Float64Array = Native;
		}
	}

	it('never reads the motion window for motion that is never corrected', () => {
		const { p, counter } = countingPredictor();
		let mono = 1000;
		for (let i = 0; i < 400; i++) {
			// Every interval slower than the one before, so the peak leaves the
			// window on every command once the window is full.
			const id = p.command({ dx: 100 * Math.pow(0.97, i), dy: 0 }, (mono += 16));
			p.ack(id, p.predicted, mono);
		}
		expect(counter.reads).toBe(0);
	});

	it('judges corrections of steady motion without catching up on the window', () => {
		const { p, counter } = countingPredictor();
		let mono = 1000;
		// A coast, then one faster interval that becomes the peak on its own.
		// Whole-pixel steps keep every later interval exactly equal to it.
		for (let i = 0; i < 40; i++) {
			const id = p.command({ dx: Math.round(100 * Math.pow(0.97, i)), dy: 0 }, (mono += 16));
			p.ack(id, { x: p.predicted.x + 3, y: 0 }, mono);
		}
		p.ack(p.command({ dx: 500, dy: 0 }, (mono += 16)), { x: p.predicted.x + 3, y: 0 }, mono);
		const before = counter.reads;
		const commands = 20;
		for (let i = 0; i < commands; i++) {
			const id = p.command({ dx: 500, dy: 0 }, (mono += 16));
			// Every acknowledgement corrects, and is judged against the peak.
			p.ack(id, { x: p.predicted.x + 3, y: 0 }, mono);
			expect(p.correcting).toBe(true);
		}
		// The newest interval alone proves each correction fits the motion limit.
		expect(counter.reads - before).toBe(commands);
	});

	it('judges every correction of decelerating motion without scanning the window', () => {
		const { p, counter } = countingPredictor();
		let mono = 1000;
		const commands = 400;
		for (let i = 0; i < commands; i++) {
			// The peak leaves the window on every command once it is full, and
			// every acknowledgement corrects past the threshold.
			const id = p.command({ dx: 100 * Math.pow(0.97, i), dy: 0 }, (mono += 16));
			expect(p.ack(id, { x: p.predicted.x + 1.5, y: 0 }, mono).divergence).toBeGreaterThan(1);
		}
		// A scan of the window would read 32 slots per correction.
		expect(counter.reads).toBeLessThanOrEqual(6 * commands);
	});

	it('catches up on at most one window after a long stretch without a correction', () => {
		const { p, counter } = countingPredictor();
		let mono = 1000;
		for (let i = 0; i < 400; i++) {
			const id = p.command({ dx: 100 * Math.pow(0.97, i), dy: 0 }, (mono += 16));
			p.ack(id, p.predicted, mono);
		}
		const id = p.command({ dx: 0, dy: 0 }, (mono += 16));
		p.ack(id, { x: p.predicted.x + 50, y: 0 }, mono);
		// The 32 intervals still in the window, each read once and compared
		// with the one queued before it.
		expect(counter.reads).toBeGreaterThanOrEqual(32);
		expect(counter.reads).toBeLessThanOrEqual(3 * 32 + 2);
	});
});

describe('createPredictor - convergence under adversarial acking', () => {
	// A client predictor and a reference authoritative fold share one apply.
	// Acks are delivered with seeded drops, duplicates, and reorderings; after
	// the final in-order ack of the last command the prediction must equal the
	// authoritative fold exactly, whatever happened in between.
	const apply = (s, c, ctx) => ({
		x: s.x + c.dx + (ctx.rng.float() - 0.5),
		y: s.y + c.dy + (ctx.rng.float() - 0.5)
	});

	function runScenario(seed, { commands = 200, windowCap = 256, famine = null } = {}) {
		const rng = createSeededRng(seed);
		const p = createPredictor({ apply, initial: { x: 0, y: 0 }, windowCap, smoothTimeMs: 100 });
		let server = { x: 0, y: 0 };
		const serverRng = createSharedRandom();
		const serverCtx = { firstTime: true, rng: serverRng };
		const pendingAcks = [];
		const trajectory = [];
		let maxWindow = 0;
		let mono = 0;
		let lastId = 0;

		const note = () => {
			if (p.windowSize > maxWindow) maxWindow = p.windowSize;
		};

		for (let i = 1; i <= commands; i++) {
			mono += 16;
			const cmd = { dx: rng.int(5) - 2, dy: rng.int(5) - 2 };
			lastId = p.command(cmd, mono);
			note();
			// The authority folds every sent command in order, exactly once.
			serverRng.reseed(lastId);
			server = apply(server, cmd, serverCtx);
			pendingAcks.push({ id: lastId, state: server });

			const starved = famine && i >= famine[0] && i < famine[1];
			const deliveries = starved ? 0 : rng.int(3);
			for (let d = 0; d < deliveries && pendingAcks.length > 0; d++) {
				const idx = rng.int(pendingAcks.length); // reorder: any pending ack
				const a = pendingAcks[idx];
				pendingAcks.splice(idx, 1);
				const roll = rng.float();
				if (roll < 0.2) continue; // dropped on the wire
				p.ack(a.id, a.state, mono);
				note();
				if (roll < 0.4) p.ack(a.id, a.state, mono); // duplicated
				note();
			}
			trajectory.push([p.predicted.x, p.predicted.y, p.windowSize, p.lastAckedId, p.overflowed]);
		}

		// The final in-order ack of the last command always arrives.
		mono += 16;
		p.ack(lastId, server, mono);
		note();
		trajectory.push([p.predicted.x, p.predicted.y, p.windowSize, p.lastAckedId, p.overflowed]);
		return { p, server, trajectory, maxWindow };
	}

	it('converges to the authoritative fold for every seed', () => {
		for (const seed of ['conv-a', 'conv-b', 'conv-c', 'conv-d']) {
			const { p, server, maxWindow } = runScenario(seed);
			expect(p.predicted).toEqual(server);
			expect(p.windowSize).toBe(0);
			expect(p.overflowed).toBe(false);
			expect(maxWindow).toBeLessThanOrEqual(256);
		}
	});

	it('converges through an ack famine that overflows a small window', () => {
		const { p, server, trajectory, maxWindow } = runScenario('famine', {
			windowCap: 16,
			famine: [80, 140]
		});
		// The famine forced the kill...
		expect(trajectory.some((step) => step[4] === true)).toBe(true);
		// ...and the recovery still lands exactly on the authority.
		expect(p.predicted).toEqual(server);
		expect(p.windowSize).toBe(0);
		expect(p.overflowed).toBe(false);
		expect(maxWindow).toBeLessThanOrEqual(16);
	});

	it('the same seed reproduces the identical trajectory', () => {
		const a = runScenario('determinism-gate');
		const b = runScenario('determinism-gate');
		expect(b.trajectory).toEqual(a.trajectory);
		expect(b.server).toEqual(a.server);
	});
});

describe('createPredictor - telemetry getters (devtools)', () => {
	it('windowCap reports the configured cap', () => {
		expect(createPredictor({ apply: moveApply, initial: { x: 0, y: 0 } }).windowCap).toBe(256);
		expect(createPredictor({ apply: moveApply, initial: { x: 0, y: 0 }, windowCap: 8 }).windowCap).toBe(8);
	});

	it('lastDivergence tracks the most recent reconciliation error magnitude', () => {
		const p = createPredictor({ apply: moveApply, initial: { x: 0, y: 0 }, smoothTimeMs: 100 });
		expect(p.lastDivergence).toBe(0); // nothing reconciled yet
		p.command({ dx: 10, dy: 0 }, 100);
		p.ack(1, { x: 0, y: 0 }, 1000); // server disagreed by 10
		expect(p.lastDivergence).toBe(10);
		// A subsequent matching ack (zero divergence) updates it back to 0.
		p.command({ dx: 0, dy: 0 }, 1100);
		p.ack(2, { x: 0, y: 0 }, 1200);
		expect(p.lastDivergence).toBe(0);
	});

	it('sync clears lastDivergence (a clean rebase has no error)', () => {
		const p = createPredictor({ apply: moveApply, initial: { x: 0, y: 0 } });
		p.command({ dx: 10, dy: 0 }, 100);
		p.ack(1, { x: 0, y: 0 }, 1000);
		expect(p.lastDivergence).toBe(10);
		p.sync({ x: 5, y: 5 }, 1);
		expect(p.lastDivergence).toBe(0);
	});

	it('correcting is true only while a correction is easing in', () => {
		const p = createPredictor({ apply: moveApply, initial: { x: 0, y: 0 }, smoothTimeMs: 100 });
		expect(p.correcting).toBe(false); // no correction yet
		p.command({ dx: 10, dy: 0 }, 100);
		p.ack(1, { x: 0, y: 0 }, 1000); // above-threshold divergence -> correction armed
		expect(p.correcting).toBe(true);
		// Drive the decay to completion; once fully landed, correcting clears.
		p.renderInto(out, 1100);
		expect(p.correcting).toBe(false);
	});
});

describe('createPredictor - ctx.key (own identity)', () => {
	it('reports the self accessor value on first application AND on replays', () => {
		const seen = [];
		let me = null;
		const p = createPredictor({
			apply: (s, c, ctx) => {
				seen.push({ key: ctx.key, firstTime: ctx.firstTime });
				return { x: s.x + c.dx, y: s.y };
			},
			initial: { x: 0, y: 0 },
			self: () => me
		});
		// Identity unknown yet: the first prediction sees null.
		p.command({ dx: 1 }, 100);
		expect(seen).toEqual([{ key: null, firstTime: true }]);
		// The sync reply lands mid-window: later applications see the key,
		// including the replay of the still-unacked tail.
		me = 'alice';
		p.command({ dx: 1 }, 116);
		p.ack(1, { x: 5, y: 0 }, 200); // divergence forces a replay of command 2
		expect(seen[1]).toEqual({ key: 'alice', firstTime: true });
		expect(seen[2]).toEqual({ key: 'alice', firstTime: false });
	});

	it('defaults to null without a self accessor', () => {
		const seen = [];
		const p = createPredictor({
			apply: (s, c, ctx) => {
				seen.push(ctx.key);
				return { x: s.x + c.dx, y: s.y };
			},
			initial: { x: 0, y: 0 }
		});
		p.command({ dx: 1 }, 100);
		expect(seen).toEqual([null]);
	});
});
