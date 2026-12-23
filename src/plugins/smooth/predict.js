/**
 * Client-side prediction with server-authoritative reconciliation.
 *
 * The invariant, enforced everywhere here: predictions are suggestions; the
 * server's output is truth. The local entity responds to input on the same
 * frame it happens by applying the developer's `apply(state, command, ctx)`
 * immediately, while every applied command waits in a sliding window of
 * un-acknowledged commands. When the server acknowledges command N with its
 * authoritative state, the window drops everything up to N, rebases on the
 * server's state, and REPLAYS the surviving tail through the same `apply` -
 * so the prediction is always "server truth plus exactly the commands the
 * server has not seen yet".
 *
 * With a correctly written `apply` the replayed prediction equals the old
 * one and nothing is visible. When they differ, the divergence is measured
 * by `computeError` and the correction is handled by perceptibility:
 *
 *   - divergence at or below `errorThreshold` snaps silently - a correction
 *     too small to see needs no easing, and easing it would smear precision;
 *   - ordinary divergence above the threshold keeps the RENDERED position continuous
 *     by recording the visual error as an offset that decays to zero over
 *     `smoothTimeMs`. The simulation state itself snaps to the corrected
 *     value immediately - only the pixels lag the correction, the next
 *     replay never builds on a lie; blackout gaps and corrections beyond the
 *     configured speed policy instead snap the render to authority.
 *
 * Replay re-runs commands many times, so `apply` must be pure with respect
 * to one-shot effects: `ctx.firstTime` is true only on a command's initial
 * application and false on every replay - guard sounds and other one-shot
 * side effects on it. `ctx.rng` is reseeded from the command id before every
 * application, so randomness drawn inside `apply` survives reconciliation
 * (see ./random.js). `ctx.key` is the predicting entity's own key, read from
 * the caller's `self` accessor (the authority sets the same key when it
 * applies the command, so an `apply` that reads it stays deterministic); it
 * is null until the caller learns its identity.
 *
 * The prediction advances one command per simulation tick, but displays
 * refresh faster than tick rate - a 120Hz panel over a 60Hz simulation
 * would render every predicted position twice, and that stair-step reads
 * as a velocity-proportional smear when the eye tracks the moving entity.
 * `renderInto` therefore sweeps each tick's motion across the measured
 * command cadence: at a command's application the rendered position stays
 * where the previous sweep had it and glides to the new prediction over
 * (slightly more than) one command interval, so a faster display samples
 * forward motion on every frame. The sweep engages only on a tick-like
 * cadence (gaps up to 100ms); sporadic commands snap exactly as before.
 * The window over-estimates the cadence by a quarter so a late command
 * lands while the previous sweep is still in flight - the remainder folds
 * into the next sweep and the motion never stalls or overshoots.
 *
 * The window is bounded by count and by age. Exceeding either bound means
 * the server has effectively gone silent: prediction is KILLED rather than
 * allowed to run away - the window clears, the entity renders the last
 * authoritative state, and `overflowed` reads true so the owner can resync
 * (a full-state sync plus the next acknowledgement re-engage prediction).
 * Acknowledgements are idempotent: anything at or below the last applied
 * ack is ignored, so a replayed or stale ack can never double-apply.
 *
 * Command ids are monotonic for the lifetime of the predictor and survive
 * `reset()` - a reconnect rebases state but never reuses an id, so a late
 * acknowledgement from the previous stream can never be confused for one
 * from the current stream.
 *
 * Further named fields (`glide`) sweep and ease like the position. `computeError`
 * does not decide about them: a correction in one of them alone eases too,
 * because its unit says nothing about whether it can be seen.
 *
 * Pure: no clocks, no timers, no imports beyond the sibling random and glide
 * modules.
 * Every time reading is a caller-supplied monotonic-milliseconds argument.
 *
 * @module svelte-adapter-uws/plugins/smooth/predict
 */

import { reportStoreFailure } from '../../client-diagnostic.js';
import { offset, readFields } from './glide.js';
import { createSharedRandom } from './random.js';

/**
 * Positional divergence: the Euclidean distance between two states' `x`/`y`.
 * States without finite numeric coordinates report zero divergence, so a
 * non-positional state snaps silently unless the caller supplies its own
 * `computeError`.
 * @param {any} a @param {any} b
 * @returns {number}
 */
function positionalError(a, b) {
	if (a === null || typeof a !== 'object' || b === null || typeof b !== 'object') return 0;
	const dx = b.x - a.x;
	const dy = b.y - a.y;
	const d = Math.sqrt(dx * dx + dy * dy);
	return Number.isFinite(d) ? d : 0;
}

/**
 * @param {{
 *   apply: (state: any, command: any, ctx: { firstTime: boolean, rng: any, key: string | null }) => any,
 *   initial: any,
 *   self?: () => string | null,
 *   computeError?: (before: any, after: any) => number,
 *   errorThreshold?: number,
 *   smoothTimeMs?: number,
 *   windowCap?: number,
 *   windowMaxAgeMs?: number,
 *   snapGapMs?: number,
 *   snapSpeedPerSec?: 'auto' | number,
 *   glide?: import('./glide.js').Glide | null
 * }} options resolved options - validation belongs to the caller's public
 *   surface. `apply` must treat its inputs as immutable and return the next
 *   state (returning the same reference means "unchanged"). `self`, when
 *   supplied, reports the caller's own entity key (or null before it is
 *   known); it is read before every application so a late-arriving identity
 *   reaches `ctx.key` without rewiring.
 */
export function createPredictor(options) {
	const apply = options.apply;
	const self = options.self;
	const computeError = options.computeError === undefined ? positionalError : options.computeError;
	const errorThreshold = options.errorThreshold === undefined ? 1 : options.errorThreshold;
	const smoothTimeMs = options.smoothTimeMs === undefined ? 100 : options.smoothTimeMs;
	const windowCap = options.windowCap === undefined ? 256 : options.windowCap;
	const windowMaxAgeMs = options.windowMaxAgeMs === undefined ? 3000 : options.windowMaxAgeMs;
	// An acknowledgement that lands more than this long after the previous one
	// means the server went quiet (a network blackout or a backgrounded tab)
	// while the local entity kept predicting. The correction it carries is a
	// discontinuity, not a lag error to ease across - the same threshold the
	// remote interpolation path uses to snap a straddle instead of smearing.
	const snapGapMs = options.snapGapMs === undefined ? 500 : options.snapGapMs;
	const speedSnaps = options.snapSpeedPerSec !== 0;
	const absoluteSpeed = typeof options.snapSpeedPerSec === 'number' ? options.snapSpeedPerSec / 1000 : 0;
	// Match the remote resume ease: a correction that would move eight times
	// faster than recent honest motion is a placement, not latency to hide.
	// Command motion supplies a local baseline independent of ack jitter.
	// The window holds the last 32 measured intervals. `speedSeq` counts the
	// intervals recorded since the window was last forgotten, and its low five
	// bits are the ring slot the next one lands in.
	const speeds = speedSnaps ? new Float64Array(32) : null;
	let speedSeq = 0;
	const durationSquared = smoothTimeMs * smoothTimeMs;
	// A correction is a placement when its squared distance exceeds the
	// absolute limit (Infinity when no ceiling is configured) or, once two
	// intervals were measured, 64 times the peak speed across smoothTimeMs.
	const absoluteLimit = speedSnaps && absoluteSpeed > 0 ? absoluteSpeed * absoluteSpeed * durationSquared : Infinity;
	// The peak comes from a monotonic queue: the intervals that can still
	// become the peak of the window, oldest first and each slower than the one
	// before it, with the sequence number each was recorded under. Recording
	// an interval only writes the ring. The queue catches up on the intervals
	// recorded since `peakSeen` when a correction asks for the peak, so motion
	// that is never corrected pays nothing for it, and a judged correction
	// pays for the intervals it has not seen yet instead of a scan of the
	// window. The queue holds at most the 32 intervals of the window it last
	// caught up with plus the 31 recorded since, so 64 slots never overflow.
	const peakSpeeds = speedSnaps ? new Float64Array(64) : null;
	const peakSeqs = speedSnaps ? new Int32Array(64) : null;
	let peakHead = 0;
	let peakTail = 0;
	let peakSeen = 0;
	// Below the small-integer range so the counter never boxes, and a
	// multiple of 32 so the wrap keeps the ring slot.
	const SPEED_SEQ_WRAP = 0x20000000;
	function recordSpeed(speed) {
		speeds[speedSeq & 31] = speed;
		// On the wrap, restart above a full window and leave `peakSeen` more
		// than a window behind, so the next peak query rebuilds the queue.
		if (++speedSeq === SPEED_SEQ_WRAP) {
			speedSeq = 64;
			peakSeen = 0;
		}
	}
	function catchUpPeak() {
		let from = peakSeen;
		if (speedSeq - from >= 32) {
			// Every interval the queue holds has left the window.
			peakHead = peakTail = 0;
			from = speedSeq > 32 ? speedSeq - 32 : 0;
		}
		for (; from < speedSeq; from++) {
			const speed = speeds[from & 31];
			// A queued interval no faster than this one can never be the peak
			// again; one at least as fast as the oldest outruns them all.
			if (peakTail === peakHead || speed >= peakSpeeds[peakHead]) peakHead = peakTail = 0;
			else while (peakSpeeds[(peakTail - 1) & 63] <= speed) peakTail = (peakTail - 1) & 63;
			peakSpeeds[peakTail] = speed;
			peakSeqs[peakTail] = from;
			peakTail = (peakTail + 1) & 63;
		}
		peakSeen = speedSeq;
		while (peakSeqs[peakHead] < speedSeq - 32) peakHead = (peakHead + 1) & 63;
		return peakSpeeds[peakHead];
	}
	function isPlacement(distanceSquared) {
		if (distanceSquared > absoluteLimit) return true;
		if (speedSeq < 2) return false;
		// Any measured interval is a lower bound on the window peak. Most
		// corrections already fit under the newest interval, so they need no
		// queue maintenance. The full peak still decides borderline cases.
		if (distanceSquared <= 64 * speeds[(speedSeq - 1) & 31] * durationSquared) return false;
		// Steady or accelerating motion corrected on every ack: the one new
		// interval is the peak on its own. Kept apart from the catch-up so the
		// common case does not carry its loops.
		const last = speedSeq - 1;
		let peak = speeds[last & 31];
		if (peakSeen === last && peak >= peakSpeeds[peakHead]) {
			peakSpeeds[0] = peak;
			peakSeqs[0] = last;
			peakHead = 0;
			peakTail = 1;
			peakSeen = speedSeq;
		} else peak = catchUpPeak();
		return distanceSquared > 64 * peak * durationSquared;
	}
	function forgetSpeeds() {
		speedSeq = peakSeen = peakHead = peakTail = 0;
	}

	const names = options.glide ? options.glide.names : null;
	const turns = options.glide ? options.glide.turns : null;
	const fields = names === null ? 0 : names.length;
	// The gliding fields beside errorOffset and sweepDelta. Their correction has
	// its own start, so the one of the position runs as without them.
	const fieldErrors = new Float64Array(fields);
	const fieldSweeps = new Float64Array(fields);
	const fieldsFrom = new Float64Array(fields);
	const fieldsTo = new Float64Array(fields);
	let fieldErrAtMono = -1;

	/** The remaining part of the correction in the gliding fields. */
	function fieldDecay(monoNow) {
		if (fieldErrAtMono < 0) return 0;
		const f = 1 - (monoNow - fieldErrAtMono) / smoothTimeMs;
		if (f > 0) return f;
		fieldErrAtMono = -1;
		return 0;
	}

	/** Last server-acknowledged authoritative state - the replay base. */
	let base = options.initial;
	/** Base plus the un-acked window replayed on top - what the owner renders. */
	let predicted = options.initial;
	let lastAckedId = 0;
	let nextId = 1;
	let overflowed = false;
	// The monotonic ms of the last applied acknowledgement, or -1 before the
	// first. The gap to the next ack tells a blackout correction (snap) apart
	// from a steady-state lag correction (ease).
	let lastAckMono = -1;

	// Start with an already consumed slot so the first command takes the
	// same path as later ones. Only entries from head onward are live.
	/** @returns {Array<{ id: number, cmd: any, sentMono: number }>} */
	function emptyWindow() {
		return [{ id: 0, cmd: undefined, sentMono: 0 }];
	}
	let pending = emptyWindow();
	let head = 1;

	function clearWindow() {
		pending = emptyWindow();
		head = 1;
	}

	// The decaying visual error offset (positional). The rendered position is
	// `predicted` plus this offset scaled by the remaining decay fraction.
	const errorOffset = { x: 0, y: 0 };
	let errAtMono = -1;

	// The render sweep (positional): the motion the latest command applied,
	// swept across the measured command cadence so a display refreshing
	// faster than the tick rate samples forward motion on every frame. The
	// rendered position is `predicted` minus the un-swept remainder of this
	// delta (plus the error offset above - the two are orthogonal and the
	// reconciliation continuity proof holds with the sweep term unchanged
	// across an ack). Armed only while commands arrive at a tick-like
	// cadence; cleared by anything that moves `predicted` outside the
	// command stream.
	const sweepDelta = { x: 0, y: 0 };
	let sweepAtMono = -1;
	let sweepMs = 0;
	let lastApplyMono = -1;
	let gapEma = -1;
	// A gap beyond this is not a tick cadence - the move snaps, as it always
	// did for sporadic commanders.
	const MAX_SWEEP_GAP_MS = 100;
	// Same-instant catch-up commands (a slow frame paying its tick debt)
	// fold into the running sweep without polluting the cadence estimate.
	const BURST_GAP_MS = 1;

	/** The un-swept fraction of the last tick's motion at `monoNow`,
	 * clearing the sweep once it has fully landed. */
	function sweepRemainder(monoNow) {
		if (sweepAtMono < 0) return 0;
		const a = (monoNow - sweepAtMono) / sweepMs;
		if (a >= 1) {
			sweepAtMono = -1;
			sweepDelta.x = 0;
			sweepDelta.y = 0;
			fieldSweeps.fill(0);
			return 0;
		}
		return a <= 0 ? 1 : 1 - a;
	}

	function clearSweep() {
		sweepDelta.x = 0;
		sweepDelta.y = 0;
		if (fields > 0) fieldSweeps.fill(0);
		sweepAtMono = -1;
	}

	// The most recent reconciliation error magnitude (computeError on the last
	// acknowledging ack), surfaced for telemetry / devtools. 0 until the first
	// reconciling ack; reset on sync / reset.
	let lastDivergence = 0;

	const rng = createSharedRandom();
	const ctx = { firstTime: true, rng, key: null };

	// Discrete one-shot events emitted from `apply` via `ctx.emitEvent`. The
	// `firstTime` gate IS the replay-suppression: an event fires only on a
	// command's initial optimistic application, never on a reconciliation replay,
	// so the shooter sees one muzzle flash and the window reconciling underneath
	// never re-fires it. (The orthogonal half lives on the authority: its echo of
	// the owner's own event is author-excluded, so the owner never double-draws
	// from the broadcast either.) The default correlation key `<commandId>:<ordinal>`
	// is minted from the SAME command id and per-command emit ordinal the authority
	// uses, so the optimistic copy and the authoritative echo of one event share a
	// key with zero coordination (an explicit `opts.key` overrides it).
	let eventSink = [];
	let currentId = 0;
	let eventOrdinal = 0;
	ctx.emitEvent = (type, data, opts) => {
		if (!ctx.firstTime) return undefined;
		const key = opts && opts.key != null ? String(opts.key) : currentId + ':' + eventOrdinal;
		eventOrdinal++;
		eventSink.push({ type: String(type), key, data, id: currentId, opts: opts || null });
		return key;
	};

	function runApply(state, commandId, command, firstTime) {
		ctx.firstTime = firstTime;
		ctx.key = self === undefined ? null : self();
		currentId = commandId;
		eventOrdinal = 0;
		rng.reseed(commandId);
		return apply(state, command, ctx);
	}

	/** The remaining decay fraction at `monoNow`, clearing the offset at zero. */
	function decayFraction(monoNow) {
		if (errAtMono < 0) return 0;
		if (smoothTimeMs <= 0) {
			errAtMono = -1;
			return 0;
		}
		const f = 1 - (monoNow - errAtMono) / smoothTimeMs;
		if (f <= 0) {
			errAtMono = -1;
			errorOffset.x = 0;
			errorOffset.y = 0;
			return 0;
		}
		return f;
	}

	function killPrediction() {
		clearWindow();
		predicted = base;
		errorOffset.x = 0;
		errorOffset.y = 0;
		errAtMono = fieldErrAtMono = -1;
		clearSweep();
		forgetSpeeds();
		overflowed = true;
	}

	/** Read two states and tell whether the second corrects a gliding field. */
	function fieldsCorrected(before, next) {
		readFields(before, names, fieldsFrom);
		readFields(next, names, fieldsTo);
		for (let j = 0; j < fields; j++) if (offset(fieldsFrom[j], fieldsTo[j], turns[j]) !== 0) return true;
		return false;
	}

	/** Ease the fields just read from where they are drawn to the correction. */
	function easeFields(monoNow) {
		const f = fieldDecay(monoNow);
		for (let j = 0; j < fields; j++) {
			fieldErrors[j] = offset(fieldsFrom[j] + fieldErrors[j] * f, fieldsTo[j], turns[j]);
		}
		fieldErrAtMono = monoNow;
	}

	function compactWindow() {
		if (head > 32 && head * 2 >= pending.length) {
			pending.splice(0, head);
			head = 0;
		}
	}

	return {
		/**
		 * Submit one command: assigns the next id, predicts it immediately
		 * (unless prediction is killed), and records it in the un-acked
		 * window. The caller transmits the command under the returned id.
		 * @param {any} cmd
		 * @param {number} monoNow client monotonic ms
		 * @returns {number} the command id
		 */
		command(cmd, monoNow) {
			const id = nextId++;
			if (overflowed) return id;
			if (
				pending.length - head >= windowCap ||
				(pending.length > head && monoNow - pending[head].sentMono > windowMaxAgeMs)
			) {
				killPrediction();
				return id;
			}
			// Capture where the sweep is rendering RIGHT NOW, before the
			// apply moves the prediction: the new sweep starts from this
			// point, so the rendered position is continuous across the
			// command boundary and any un-swept remainder folds forward.
			const prev = predicted;
			const prevPositional =
				prev !== null && typeof prev === 'object' && typeof prev.x === 'number';
			let fromX = 0;
			let fromY = 0;
			if (prevPositional) {
				const rem = sweepRemainder(monoNow);
				fromX = prev.x - sweepDelta.x * rem;
				fromY = prev.y - sweepDelta.y * rem;
				if (fields > 0) {
					readFields(prev, names, fieldsFrom);
					for (let j = 0; j < fields; j++) fieldsFrom[j] -= fieldSweeps[j] * rem;
				}
			}
			const emittedBefore = eventSink.length;
			try { predicted = runApply(predicted, id, cmd, true); }
			catch {
				eventSink.length = emittedBefore;
				killPrediction();
				reportStoreFailure();
				return id;
			}
			// When each command is acknowledged before the next, reuse
			// the single consumed slot. Write it only after apply succeeds,
			// and never overwrite a command that still needs replay.
			if (head === 1 && pending.length === 1) {
				const slot = pending[0];
				slot.id = id;
				slot.cmd = cmd;
				slot.sentMono = monoNow;
				head = 0;
			} else pending.push({ id, cmd, sentMono: monoNow });
			const next = predicted;
			const gap = lastApplyMono >= 0 ? monoNow - lastApplyMono : -1;
			lastApplyMono = monoNow;
			if (
				prevPositional && gap >= 0 && gap <= MAX_SWEEP_GAP_MS &&
				next !== null && typeof next === 'object' && typeof next.x === 'number'
			) {
				// An unchanged cadence has the same average and sweep duration.
				if (gap >= BURST_GAP_MS && gap !== gapEma) {
					gapEma = gapEma < 0 ? gap : gapEma + (gap - gapEma) * 0.2;
					sweepMs = Math.min(125, Math.max(1, gapEma * 1.25));
				}
				// A same-instant catch-up burst is not another measured interval;
				// it must neither establish nor evict the motion baseline.
				if (speeds && gap >= BURST_GAP_MS) {
					const vx = (next.x - prev.x) / gap;
					const vy = (next.y - prev.y) / gap;
					const speed = vx * vx + vy * vy;
					if (Number.isFinite(speed)) recordSpeed(speed);
				}
				const dx = next.x - fromX;
				const dy = next.y - fromY;
				let moved = dx !== 0 || dy !== 0;
				if (fields > 0) {
					readFields(next, names, fieldsTo);
					for (let j = 0; j < fields; j++) {
						fieldSweeps[j] = -offset(fieldsFrom[j], fieldsTo[j], turns[j]);
						if (fieldSweeps[j] !== 0) moved = true;
					}
				}
				if (gapEma >= 0 && moved) {
					sweepDelta.x = dx;
					sweepDelta.y = dy;
					sweepAtMono = monoNow;
				} else {
					clearSweep();
				}
			} else {
				clearSweep();
				if (gap > MAX_SWEEP_GAP_MS) gapEma = -1;
			}
			return id;
		},

		/**
		 * Drain the discrete events `apply` emitted during the most recent
		 * `command()` (its optimistic, first-time application). The caller
		 * delivers them locally (`origin:'local'`) the same frame the command was
		 * issued. A reconciliation replay emits nothing (the `firstTime` gate), so
		 * this only ever carries a single command's optimistic events; it clears
		 * the queue so the next command starts empty.
		 * @returns {Array<{ type: string, key: string, data: any, id: number, opts: any }>}
		 */
		drainEvents() {
			if (eventSink.length === 0) return [];
			const out = eventSink;
			eventSink = [];
			return out;
		},

		/**
		 * Apply a server acknowledgement: authoritative state for everything
		 * through `ackedId`. Drops the confirmed window prefix, rebases, and
		 * replays the surviving tail. Idempotent - an ack at or below the
		 * last applied one returns null and changes nothing.
		 * @param {number} ackedId
		 * @param {any} state the authoritative state at `ackedId`
		 * @param {number} monoNow client monotonic ms
		 * @returns {{ divergence: number, sentMono: number | undefined } | null}
		 *   `sentMono` is the acknowledged command's send time when it was
		 *   still in the window - the caller's round-trip clock sample.
		 */
		ack(ackedId, state, monoNow) {
			// Reject ids outside this predictor's own issued space: an id this
			// predictor never issued cannot acknowledge its commands. A fresh
			// view on a live connection can otherwise inherit a foreign or
			// stale watermark (a previous view's surviving server-side entity)
			// and ignore every acknowledgement of its own stream.
			if (typeof ackedId !== 'number' || ackedId <= lastAckedId || ackedId >= nextId) return null;
			lastAckedId = ackedId;
			base = state;

			if (overflowed) {
				// Recovery: the window was dropped when prediction was killed,
				// so the authoritative state is all there is. Snap to it - a
				// multi-second-stale position is a discontinuity, not an error
				// to ease - and re-engage prediction for the next command.
				predicted = state;
				overflowed = false;
				lastDivergence = 0;
				lastAckMono = monoNow;
				return { divergence: 0, sentMono: undefined };
			}

			let sentMono;
			while (head < pending.length && pending[head].id <= ackedId) {
				if (pending[head].id === ackedId) sentMono = pending[head].sentMono;
				head++;
			}
			compactWindow();

			const before = predicted;
			let next = state;
			for (let i = head; i < pending.length; i++) {
				const entry = pending[i];
				next = runApply(next, entry.id, entry.cmd, false);
			}
			predicted = next;

			const divergence = computeError(before, next);
			lastDivergence = divergence;
			let placed = false;
			if (divergence > errorThreshold && smoothTimeMs > 0) {
				const ackGap = lastAckMono >= 0 ? monoNow - lastAckMono : 0;
				if (snapGapMs > 0 && ackGap > snapGapMs) {
					// The server was silent for a blackout-sized span while the
					// local entity kept predicting, so this correction spans
					// however far the prediction ran unsupervised. Easing it
					// would smear the entity across that whole gap over
					// smoothTimeMs; snap instead (predicted already holds the
					// corrected state) and drop any decaying offset. This is the
					// local mirror of the remote path's snapGapMs discontinuity
					// snap - without it a mid-length background/blackout resume
					// (shorter than the window-age kill) rubber-bands the avatar.
					errorOffset.x = 0;
					errorOffset.y = 0;
					errAtMono = -1;
					// predicted just moved discontinuously to authority, so a sweep
					// armed for the pre-gap motion would render a phantom offset
					// against the relocated basis (the ease path's continuity proof
					// does not hold once the offset is zeroed). Clear it, as the
					// other discontinuity handlers (kill, rebase) do.
					clearSweep();
				} else {
					// Keep the RENDERED position continuous: the new offset spans
					// from the previously rendered point (old prediction plus any
					// still-decaying offset) to the corrected prediction. The
					// offset is positional by contract - a custom computeError may
					// flag divergence on a state without coordinates (or a null
					// state), and that correction snaps instead.
					const f = decayFraction(monoNow);
					if (
						before !== null && typeof before === 'object' && typeof before.x === 'number' &&
						next !== null && typeof next === 'object' && typeof next.x === 'number'
					) {
						errorOffset.x = before.x + errorOffset.x * f - next.x;
						errorOffset.y = before.y + errorOffset.y * f - next.y;
						if (speedSnaps && isPlacement(errorOffset.x * errorOffset.x + errorOffset.y * errorOffset.y)) {
							errorOffset.x = errorOffset.y = 0;
							errAtMono = -1;
							clearSweep();
							placed = true;
						} else errAtMono = monoNow;
					}
				}
			}
			// An acknowledgement that agrees leaves the sweep alone, also after a rest.
			if (fields > 0 && smoothTimeMs > 0 && (placed || fieldsCorrected(before, next))) {
				if (placed || (snapGapMs > 0 && lastAckMono >= 0 && monoNow - lastAckMono > snapGapMs)) {
					fieldErrAtMono = -1;
					fieldSweeps.fill(0);
				} else easeFields(monoNow);
			}
			lastAckMono = monoNow;
			return { divergence, sentMono };
		},

		/**
		 * Full-state rebase from a sync reply (reconnect, recovery): drops
		 * the window, adopts the server's state and ack watermark, clears
		 * any correction, and re-engages prediction. The watermark is clamped
		 * into this predictor's own issued id space - a server-side entity
		 * that outlived a previous view reports that view's watermark, which
		 * must never block this stream's acknowledgements.
		 * Commands held for this sync have never reached the authority.
		 * Preserve their predictions and replay them without local events.
		 * @param {any} state @param {number} ackedId
		 * @param {number} [firstUnsent] First queued command id
		 */
		sync(state, ackedId, firstUnsent = nextId) {
			base = state;
			predicted = state;
			const watermark = typeof ackedId === 'number' && ackedId >= 0 ? ackedId : 0;
			lastAckedId = Math.min(watermark, firstUnsent - 1);
			while (head < pending.length && pending[head].id < firstUnsent) head++;
			if (head === pending.length) clearWindow();
			else {
				pending = pending.slice(head);
				head = 0;
				try {
					for (const entry of pending) predicted = runApply(predicted, entry.id, entry.cmd, false);
				} catch {
					// A failed correction still leaves the wire inputs ready to send.
					reportStoreFailure();
					predicted = base;
					clearWindow();
				}
			}
			errorOffset.x = 0;
			errorOffset.y = 0;
			errAtMono = fieldErrAtMono = -1;
			clearSweep();
			lastApplyMono = -1;
			gapEma = -1;
			forgetSpeeds();
			lastDivergence = 0;
			overflowed = false;
			// A sync already snapped state to authority; the next ack must not
			// read the reconnect span as a blackout gap and re-snap a no-op.
			lastAckMono = -1;
		},

		/**
		 * Adopt an authoritative state outside the acknowledgement stream
		 * (server-side motion between commands, an echoed own-entity frame).
		 * Applies only while NO command awaits acknowledgement - with
		 * commands in flight the acknowledgement is the reconciliation
		 * carrier and an interleaved state would rebase onto the wrong
		 * point in the timeline.
		 * @param {any} state
		 * @returns {boolean} true when adopted
		 */
		rebase(state) {
			if (pending.length > head) return false;
			base = state;
			predicted = state;
			// An adoption outside the command stream moved the prediction
			// discontinuously; a sweep armed for the old motion would render
			// a phantom offset against the new basis.
			clearSweep();
			return true;
		},

		/**
		 * Age check for a quiet window: a caller's frame loop invokes this so
		 * a server that stopped acknowledging kills prediction even when no
		 * new command arrives to trigger the bound.
		 * @param {number} monoNow
		 * @returns {boolean} true when prediction is (now) killed
		 */
		checkOverflow(monoNow) {
			if (!overflowed && pending.length > head && monoNow - pending[head].sentMono > windowMaxAgeMs) {
				killPrediction();
			}
			return overflowed;
		},

		/**
		 * Resolve the rendered position into `out` (caller-owned scratch):
		 * the predicted coordinates minus the un-swept remainder of the last
		 * tick's motion, plus the decaying correction offset.
		 * @param {{ x: number, y: number, g?: Float64Array | null }} out `g` takes
		 *   the gliding fields, NaN for one that cannot glide
		 * @param {number} monoNow
		 * @returns {boolean} true while a sweep is in flight or a correction
		 *   is still decaying (the caller's render loop must keep painting)
		 */
		renderInto(out, monoNow) {
			const f = decayFraction(monoNow);
			const rem = sweepRemainder(monoNow);
			const p = predicted;
			if (p !== null && typeof p === 'object' && typeof p.x === 'number') {
				out.x = p.x - sweepDelta.x * rem + errorOffset.x * f;
				out.y = p.y - sweepDelta.y * rem + errorOffset.y * f;
			} else {
				out.x = NaN;
				out.y = NaN;
			}
			if (fields > 0) {
				const e = fieldDecay(monoNow);
				readFields(p, names, out.g);
				for (let j = 0; j < fields; j++) out.g[j] += fieldErrors[j] * e - fieldSweeps[j] * rem;
			}
			return errAtMono >= 0 || sweepAtMono >= 0 || fieldErrAtMono >= 0;
		},

		/** The current prediction (simulation truth, no visual offset). */
		get predicted() {
			return predicted;
		},

		/** The last authoritative state the server confirmed. */
		get base() {
			return base;
		},

		/** Number of commands awaiting acknowledgement. */
		get windowSize() {
			return pending.length - head;
		},

		get lastAckedId() {
			return lastAckedId;
		},

		/** True while prediction is killed pending recovery. */
		get overflowed() {
			return overflowed;
		},

		/** The un-acked command window cap; exceeding it kills prediction (telemetry). */
		get windowCap() {
			return windowCap;
		},

		/** The most recent reconciliation error magnitude (devtools / telemetry). */
		get lastDivergence() {
			return lastDivergence;
		},

		/** True while a reconciliation correction is still easing in (devtools / telemetry). */
		get correcting() {
			return errAtMono >= 0 || fieldErrAtMono >= 0;
		},

		/**
		 * Forget state and window but never ids: a reconnect rebases through
		 * `sync()`, and ids stay unique across the predictor's lifetime.
		 * @param {any} [initial] replacement state; defaults to the
		 *   construction-time initial
		 */
		reset(initial) {
			base = initial === undefined ? options.initial : initial;
			predicted = base;
			lastAckedId = 0;
			clearWindow();
			errorOffset.x = 0;
			errorOffset.y = 0;
			errAtMono = fieldErrAtMono = -1;
			clearSweep();
			lastApplyMono = -1;
			gapEma = -1;
			forgetSpeeds();
			lastDivergence = 0;
			overflowed = false;
			// Same rationale as sync(): a post-reset ack must not read the span
			// since the pre-reset ack as a blackout gap and spuriously snap.
			lastAckMono = -1;
			eventSink = [];
		}
	};
}
