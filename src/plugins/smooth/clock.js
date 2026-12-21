/**
 * Server-clock offset estimator.
 *
 * Maintains an estimate of the server's wall clock on a client, expressed as
 * an offset against the client's MONOTONIC clock, so that
 * `estServerNow(monotonicNow())` yields the server's current wall time. The
 * estimate is what render-in-the-past interpolation needs (a stable,
 * jitter-free time axis shared with the server's frame stamps) and what
 * server-compared command timestamps need (an absolute server-epoch value).
 *
 * Sampling model:
 *
 *   - Every server-stamped frame is a ONE-WAY sample: the stamp was written at
 *     send time and observed at `recvMono`, so `stamp - recvMono` equals the
 *     true offset MINUS that frame's downstream delay - always a lower bound.
 *     The maximum over recent samples therefore approaches the true offset
 *     from below, biased only by the fastest frame's transit time.
 *   - A request/reply pair (`seed`) additionally yields an UPPER bound from
 *     the send leg: `stamp - sendMono` equals the true offset PLUS the
 *     upstream delay. The upper-bound minimum is kept in symmetric coarse time
 *     buckets alongside the lower-bound maximum so noisy congestion spikes do
 *     not loosen a tight recent ceiling, while stale ceilings rotate out with
 *     drift (and remain bounded by `upperTtlMs`). The target is clamped under
 *     the freshest active upper bound, so a queue of slow frames can never
 *     push the estimate above what the round trip proved.
 *
 * The lower-bound maximum is kept in coarse time buckets and the maximum is
 * taken over the last few buckets, so the estimate tracks slow clock drift
 * instead of latching a months-old fastest sample.
 *
 * The APPLIED offset moves toward the target through a slew limiter: a small
 * bounded correction per unit of real time, so the time axis the render loop
 * reads never jumps (a jump would teleport every interpolated entity). The
 * first sample, and any divergence beyond `snapMs`, snaps instead - there is
 * nothing smooth about being a second off.
 *
 * Pure: no clocks, no timers, no imports. Every method takes the relevant
 * time reading as an argument, so the same code runs on the main thread, in
 * a worker, and under a deterministic simulation harness unchanged.
 *
 * @module svelte-adapter-uws/plugins/smooth/clock
 */

/**
 * @param {{ bucketMs?: number, buckets?: number, slewRate?: number, snapMs?: number, upperTtlMs?: number }} [options]
 *   `bucketMs` x `buckets` is the sliding window the lower-bound maximum is
 *   taken over (default 30s x 4). `slewRate` is the maximum applied-offset
 *   correction in ms per ms of monotonic time (default 0.05). `snapMs` is the
 *   divergence past which the applied offset snaps to the target instead of
 *   slewing (default 1000). `upperTtlMs` bounds how long a round-trip upper
 *   bound stays authoritative (default 300000).
 */
export function createServerClock(options = {}) {
	const bucketMs = options.bucketMs === undefined ? 30000 : options.bucketMs;
	const bucketCount = options.buckets === undefined ? 4 : options.buckets;
	const slewRate = options.slewRate === undefined ? 0.05 : options.slewRate;
	const snapMs = options.snapMs === undefined ? 1000 : options.snapMs;
	const upperTtlMs = options.upperTtlMs === undefined ? 300000 : options.upperTtlMs;

	// Lower-bound maxima and symmetric upper-bound minima per bucket;
	// -Infinity / Infinity mark empty buckets. Fixed-size and reused - nothing
	// here allocates after creation.
	const buckets = new Float64Array(bucketCount).fill(-Infinity);
	const upperBuckets = new Float64Array(bucketCount).fill(Infinity);
	const upperBucketAt = new Float64Array(bucketCount).fill(-Infinity);
	let bucketBase = -1; // monotonic time the current bucket started, -1 = never
	let bucketIndex = 0;

	let applied = 0;
	let hasApplied = false;
	let lastSlewMono = -Infinity;

	/** Rotate buckets forward so `mono` falls inside the current bucket. */
	function rotate(mono) {
		if (bucketBase < 0) {
			bucketBase = mono;
			return;
		}
		const elapsed = mono - bucketBase;
		if (elapsed < bucketMs) return;
		const steps = Math.floor(elapsed / bucketMs);
		if (steps >= bucketCount) {
			buckets.fill(-Infinity);
			upperBuckets.fill(Infinity);
			upperBucketAt.fill(-Infinity);
			bucketBase = mono;
			bucketIndex = 0;
			return;
		}
		for (let s = 0; s < steps; s++) {
			bucketBase += bucketMs;
			bucketIndex = (bucketIndex + 1) % bucketCount;
			buckets[bucketIndex] = -Infinity;
			upperBuckets[bucketIndex] = Infinity;
			upperBucketAt[bucketIndex] = -Infinity;
		}
	}

	function currentLower() {
		let max = -Infinity;
		for (let i = 0; i < bucketCount; i++) {
			if (buckets[i] > max) max = buckets[i];
		}
		return max;
	}

	function currentUpper(mono) {
		let min = Infinity;
		for (let i = 0; i < bucketCount; i++) {
			const v = upperBuckets[i];
			if (v < min && (mono - upperBucketAt[i]) <= upperTtlMs) min = v;
		}
		return min;
	}

	function target(mono) {
		const max = currentLower();
		if (max === -Infinity) return null;
		const upper = currentUpper(mono);
		return max > upper ? upper : max;
	}

	return {
		/**
		 * Feed a one-way sample: a server wall-clock stamp observed at the
		 * given client-monotonic time. Cheap enough to call per frame.
		 * @param {number} serverT  server wall-clock ms
		 * @param {number} recvMono client monotonic ms at receipt
		 */
		sample(serverT, recvMono) {
			if (typeof serverT !== 'number' || !Number.isFinite(serverT)) return;
			if (typeof recvMono !== 'number' || !Number.isFinite(recvMono)) return;
			rotate(recvMono);
			const cand = serverT - recvMono;
			if (cand > buckets[bucketIndex]) buckets[bucketIndex] = cand;
		},

		/**
		 * Feed a round-trip sample: a server stamp produced between a request
		 * sent at `sendMono` and its reply received at `recvMono`. Records the
		 * recv-leg lower bound like {@link sample} and the send-leg upper bound.
		 * @param {number} serverT  server wall-clock ms
		 * @param {number} sendMono client monotonic ms when the request left
		 * @param {number} recvMono client monotonic ms when the reply arrived
		 */
		seed(serverT, sendMono, recvMono) {
			if (typeof serverT !== 'number' || !Number.isFinite(serverT)) return;
			if (typeof sendMono !== 'number' || !Number.isFinite(sendMono)) return;
			if (typeof recvMono !== 'number' || !Number.isFinite(recvMono) || recvMono < sendMono) return;
			this.sample(serverT, recvMono);
			const upperCand = serverT - sendMono;
			if (
				upperBuckets[bucketIndex] === Infinity ||
				(recvMono - upperBucketAt[bucketIndex]) > upperTtlMs ||
				upperCand < upperBuckets[bucketIndex]
			) {
				upperBuckets[bucketIndex] = upperCand;
				upperBucketAt[bucketIndex] = recvMono;
			}
		},

		/**
		 * The estimated server wall time at the given client-monotonic reading,
		 * or `null` before the first sample. Advances the slew limiter unless
		 * `peek` is truthy (a pure read that never initializes the applied
		 * offset or advances slew state).
		 * @param {number} monoNow
		 * @param {boolean} [peek]
		 * @returns {number | null}
		 */
		estServerNow(monoNow, peek) {
			const t = target(monoNow);
			if (t === null) return hasApplied ? monoNow + applied : null;
			let next = t;
			if (hasApplied) {
				const diff = t - applied;
				if (diff <= snapMs && diff >= -snapMs) {
					const dt = monoNow - lastSlewMono;
					const limit = dt > 0 ? dt * slewRate : 0;
					next = applied + (diff > limit ? limit : diff < -limit ? -limit : diff);
				}
			}
			if (!peek) {
				applied = next;
				hasApplied = true;
				lastSlewMono = monoNow;
			}
			return monoNow + next;
		},

		/**
		 * Current two-sided offset uncertainty `max(0, upper - lower)` in ms at
		 * `monoNow`, or `Infinity` when unseeded or without an active upper bound.
		 * Pure read: does not advance the slew limiter or mutate buckets.
		 * @param {number} monoNow
		 * @returns {number}
		 */
		uncertainty(monoNow) {
			if (typeof monoNow !== 'number' || !Number.isFinite(monoNow)) return Infinity;
			const lower = currentLower();
			if (lower === -Infinity) return Infinity;
			const upper = currentUpper(monoNow);
			if (upper === Infinity) return Infinity;
			const span = upper - lower;
			return span > 0 ? span : 0;
		},

		/** The currently applied offset (ms), or `null` before the first sample. */
		offset() {
			return hasApplied ? applied : null;
		},

		/** Forget everything (a reconnect may land on a different machine). */
		reset() {
			buckets.fill(-Infinity);
			upperBuckets.fill(Infinity);
			upperBucketAt.fill(-Infinity);
			bucketBase = -1;
			bucketIndex = 0;
			applied = 0;
			hasApplied = false;
			lastSlewMono = -Infinity;
		}
	};
}
