import { reportPostureObserverError } from './hook-failure-diagnostic.js';

/**
 * Resolve which pressure signal (if any) is firing for a given sample.
 *
 * Precedence is fixed: MEMORY beats CPU_QUOTA beats PSI beats PUBLISH_RATE
 * beats SUBSCRIBERS. Memory is the most urgent signal because the worker is
 * approaching OOM. CPU_QUOTA comes next: a quota-throttled container is not
 * merely contended, it is periodically STOPPED by the scheduler - the most
 * actionable external cause (raise the quota). PSI follows: kernel-observed
 * stall time is a sharper overload read than any process-local proxy.
 * Publish rate is next because CPU saturation cascades fastest; subscriber
 * ratio comes last because heavy fan-out degrades gracefully.
 *
 * Any threshold may be `false` to disable that signal entirely. A signal
 * fires when the corresponding sample value is greater than or equal to
 * its threshold. The kernel-sourced sample fields (`psiCpuSome10`,
 * `psiMemoryFull10`, `psiIoFull10`, `cpuThrottledRatio`) are simply absent
 * on hosts without the source, which never fires the comparison - the
 * non-Linux path is byte-identical.
 *
 * Pure: no I/O, no globals. Suitable for unit tests.
 *
 * @param {{ heapUsedRatio: number, publishRate: number, subscriberRatio: number, psiCpuSome10?: number, psiMemoryFull10?: number, psiIoFull10?: number, cpuThrottledRatio?: number }} sample
 * @param {{ memoryHeapUsedRatio: number | false, publishRatePerSec: number | false, subscriberRatio: number | false, psiCpuSome?: number | false, psiMemoryFull?: number | false, psiIoFull?: number | false, cpuThrottledRatio?: number | false }} thresholds
 * @returns {'NONE' | 'PUBLISH_RATE' | 'SUBSCRIBERS' | 'MEMORY' | 'CPU_QUOTA' | 'PSI'}
 */
export function computePressureReason(sample, thresholds) {
	if (
		thresholds.memoryHeapUsedRatio !== false &&
		sample.heapUsedRatio >= thresholds.memoryHeapUsedRatio
	) {
		return 'MEMORY';
	}
	if (
		thresholds.cpuThrottledRatio !== undefined && thresholds.cpuThrottledRatio !== false &&
		sample.cpuThrottledRatio !== undefined &&
		sample.cpuThrottledRatio >= thresholds.cpuThrottledRatio
	) {
		return 'CPU_QUOTA';
	}
	if (
		(thresholds.psiCpuSome !== undefined && thresholds.psiCpuSome !== false &&
			sample.psiCpuSome10 !== undefined && sample.psiCpuSome10 >= thresholds.psiCpuSome) ||
		(thresholds.psiMemoryFull !== undefined && thresholds.psiMemoryFull !== false &&
			sample.psiMemoryFull10 !== undefined && sample.psiMemoryFull10 >= thresholds.psiMemoryFull) ||
		(thresholds.psiIoFull !== undefined && thresholds.psiIoFull !== false &&
			sample.psiIoFull10 !== undefined && sample.psiIoFull10 >= thresholds.psiIoFull)
	) {
		return 'PSI';
	}
	if (
		thresholds.publishRatePerSec !== false &&
		sample.publishRate >= thresholds.publishRatePerSec
	) {
		return 'PUBLISH_RATE';
	}
	if (
		thresholds.subscriberRatio !== false &&
		sample.subscriberRatio >= thresholds.subscriberRatio
	) {
		return 'SUBSCRIBERS';
	}
	return 'NONE';
}

/**
 * Layer the capacity-pressure reason on top of an already-computed pressure
 * reason. `CAPACITY` surfaces only when the protection posture is engaged
 * (`elevated` or `siege`) and no higher-urgency reason is already active.
 * `MEMORY` is the only reason that outranks it (the worker is near OOM - that
 * wins); for any other base reason `CAPACITY` takes precedence because
 * over-capacity admission is the more actionable upgrade-layer signal.
 *
 * Pure: no I/O, no globals. Keeping it separate leaves `computePressureReason`
 * a single-responsibility precedence function and makes this trivially
 * testable. When the posture is `normal` the base reason passes through
 * untouched, so the zero-config path is byte-identical.
 *
 * @param {'NONE' | 'PUBLISH_RATE' | 'SUBSCRIBERS' | 'MEMORY' | 'CPU_QUOTA' | 'PSI'} reason base reason
 * @param {'normal' | 'elevated' | 'siege'} protection live posture level
 * @returns {'NONE' | 'PUBLISH_RATE' | 'SUBSCRIBERS' | 'MEMORY' | 'CPU_QUOTA' | 'PSI' | 'CAPACITY'}
 */
export function applyCapacityReason(reason, protection) {
	if (reason === 'MEMORY') return 'MEMORY';
	if (protection === 'elevated' || protection === 'siege') return 'CAPACITY';
	return reason;
}

/**
 * Count a refusal at the gate that made the decision. Two refusals are recorded
 * for the reason metric but do NOT feed the over-capacity signal that escalates
 * the posture:
 *   - `siege` sheds before checking any gate, so it carries no fresh capacity
 *     information.
 *   - `cursor_lane` means the deprioritised cursor sub-budget is full, not that
 *     main-WebSocket capacity is exhausted: the main ceiling can be wide open.
 *     The cursor lane is documented to never starve main admission, so a flood
 *     of cursor upgrades must not escalate the posture into siege and shed the
 *     main lane. Genuine main saturation still surfaces through the main lane's
 *     own `over_capacity` / `connection_capacity` rejects, which do count.
 * @param {{ recordCapacityReject(): void } | null} posture
 * @param {'siege' | 'over_capacity' | 'cursor_lane' | 'connection_capacity' | 'deferred_overflow'} reason
 */
export function recordAdmissionRefusal(posture, reason) {
	if (reason !== 'siege' && reason !== 'cursor_lane') posture?.recordCapacityReject();
	return reason;
}

/**
 * Graduated protection posture over the 1 Hz pressure signal. Three working
 * levels (`normal | elevated | siege`); an explicit `pin` freezes the level for
 * incident response or testing, otherwise the level resolves from the live
 * signal. It owns no timer: `.tick` is driven by the existing pressure sampler,
 * once per sample.
 *
 * Escalation is fast, relaxation is slow (asymmetric dwell), damping brief
 * spikes around a threshold. Capacity rejects raise siege and their absence ends
 * it, whatever the base pressure says: a signal that stays, such as one
 * connection with many topics, must not keep a worker with free places shut.
 * Under a continuing upgrade flood, siege short-circuit refusals do not feed
 * fresh capacity rejects, so the rolling reject rate decays into an elevated
 * probe while configured admission ceilings stay enforced, then re-escalates
 * if the flood persists.
 *
 * The reject accounting is deliberately minimal: a single decayed integer that
 * counts only real admission-capacity rejects (`maxConcurrent`, cursor lane,
 * `maxConnections`, or a full deferred-upgrade queue). It is never a per-IP
 * structure, so it cannot itself be grown into a DoS vector. The per-IP
 * rate-limit reject feeds a separate, intentionally inert counter - it is an
 * attack signal, not a capacity signal, and must never drive escalation.
 *
 * @param {{
 *   admission: { maxConcurrent: number, maxConnections?: number, maxDeferred?: number },
 *   getThresholds: () => { sampleIntervalMs?: number },
 *   pin?: 'normal' | 'elevated' | 'siege',
 *   onTransition?: (from: 'normal' | 'elevated' | 'siege', to: 'normal' | 'elevated' | 'siege') => void
 * }} cfg
 *   admission: the live admission gate; the smallest enabled handshake/live
 *     ceiling is the basis for the over-capacity escalation threshold.
 *   getThresholds: resolver for the live pressure thresholds (read lazily so the
 *     posture always reflects the gate's current settings).
 *   pin: when set, freezes the level; `.tick` then only runs the reject decay.
 *   onTransition: observer fired once per level change, after the machine has
 *     settled on the new level. A pinned machine never changes level, so it
 *     never fires. Exceptions are contained; a throwing observer cannot wedge
 *     the machine.
 * @returns {{
 *   readonly level: 'normal' | 'elevated' | 'siege',
 *   readonly rejectedPerSecond: number,
 *   recordCapacityReject(): void,
 *   recordRateLimitReject(): void,
 *   tick(snapshot: { active: boolean }): void
 * }}
 */
export function createPosture(cfg) {
	// Dwell lengths in SAMPLES (the sampler is ~1 Hz, so 5 samples ~= 5s).
	// Escalate fast, relax slow: the relax dwell is the hysteresis band.
	const ESCALATE_ELEVATED_SAMPLES = 5;   // normal -> elevated
	const ESCALATE_SIEGE_SAMPLES = 10;     // elevated -> siege
	const RELAX_SAMPLES = 10;              // any downward step (the longer dwell)

	const admission = cfg.admission;
	const pin = cfg.pin === 'normal' || cfg.pin === 'elevated' || cfg.pin === 'siege'
		? cfg.pin
		: null;
	const onTransition = typeof cfg.onTransition === 'function' ? cfg.onTransition : null;

	let level = pin !== null ? pin : 'normal';
	// Single decayed integer. Counts ONLY admission-capacity rejects (the true
	// over-capacity signal). NOT the per-IP rate-limit rejects, NOT a per-IP
	// map, so it can never itself be a DoS vector. Incremented at the reject
	// site; folded into a rolling rate once per tick.
	let rejectAccum = 0;
	let rejectedPerSecond = 0;
	// A separate, intentionally inert counter for the per-IP rate-limit reject.
	// It exists so the reject site has somewhere to report without touching the
	// capacity rate; nothing reads it for escalation. Kept bounded by the same
	// decay so it never grows without limit.
	let rateLimitAccum = 0;
	// Asymmetric dwell counters. Each advances at most once per tick.
	let activeRun = 0;     // consecutive samples with snapshot.active
	let overCapRun = 0;    // consecutive samples with the over-capacity reject rate
	let quietRun = 0;      // consecutive calm samples (for relaxation)

	// elevated -> siege fires when over-capacity rejects run at >= 2x what the
	// gate admits per sample, sustained across the siege dwell. Derived from the
	// enabled ceiling, never a magic number. With neither ceiling enabled the
	// gate never emits a capacity reject, so the threshold is Infinity and siege
	// is unreachable via auto resolution (a pinned siege still works).
	function siegeRejectRate() {
		const handshakeCeiling = (admission && admission.maxConcurrent) || 0;
		const connectionCeiling = (admission && admission.maxConnections) || 0;
		const ceiling = handshakeCeiling > 0 && connectionCeiling > 0
			? Math.min(handshakeCeiling, connectionCeiling)
			: Math.max(handshakeCeiling, connectionCeiling);
		return ceiling > 0 ? ceiling * 2 : Infinity;
	}

	return {
		/** Live working level. Property read. */
		get level() { return level; },
		/**
		 * Rolling over-capacity reject rate: the decayed per-second value plus
		 * any rejects accumulated since the last tick, so a fresh burst is
		 * visible immediately and a quiet period decays it back toward zero. A
		 * single integer; never a per-IP structure.
		 */
		get rejectedPerSecond() { return rejectAccum + rejectedPerSecond; },

		/**
		 * Increment at an admission-capacity reject site. One integer add, no
		 * argument, so there is no per-IP key to record.
		 */
		recordCapacityReject() { rejectAccum++; },

		/**
		 * Increment at the per-IP rate-limit reject site. Deliberately separate
		 * from the capacity rate so an attack-driven 429 storm can never push
		 * the posture toward siege.
		 */
		recordRateLimitReject() { rateLimitAccum++; },

		/**
		 * Advance the machine exactly once per pressure sample. `snapshot` is the
		 * just-folded pressure snapshot (its `active` flag already set for this
		 * sample). Pure level math plus the reject-rate decay; no I/O.
		 *
		 * @param {{ active: boolean }} snapshot
		 */
		tick(snapshot) {
			// Capture this sample's fresh over-capacity rejects before folding,
			// then roll them into a 1s rate and decay. A burst in one window
			// still half-counts in the next, so a single-sample spike neither
			// sticks nor instantly vanishes. Integer halving keeps it
			// allocation-free and bounded.
			const freshRejects = rejectAccum;
			rejectedPerSecond = rejectAccum + (rejectedPerSecond >> 1);
			rejectAccum = 0;
			rateLimitAccum = 0;

			// A pinned level freezes the machine; only the decay above runs.
			if (pin !== null) return;

			const prev = level;

			const active = snapshot != null && snapshot.active === true;
			// Escalation tracks this sample's FRESH over-capacity rejects against
			// the per-sample ceiling, so the threshold means exactly what it says:
			// twice the admit rate per sample. The longer siege dwell - not a
			// rolling decay tail - is what keeps a single momentary spike from
			// climbing to siege.
			const siegeThreshold = siegeRejectRate();
			const overCapacity = freshRejects >= siegeThreshold;
			// While siege is shedding upgrades, wait only for the real gate's
			// rolling rate to fall below its entry threshold. Elevated also
			// needs base pressure to clear before returning to normal.
			const calm = level === 'siege' ? rejectedPerSecond < siegeThreshold : !active && freshRejects === 0;

			activeRun = active ? activeRun + 1 : 0;
			overCapRun = overCapacity ? overCapRun + 1 : 0;
			quietRun = calm ? quietRun + 1 : 0;

			if (level === 'normal') {
				if (activeRun >= ESCALATE_ELEVATED_SAMPLES) {
					level = 'elevated';
					overCapRun = 0;
					quietRun = 0;
				}
			} else if (level === 'elevated') {
				if (overCapRun >= ESCALATE_SIEGE_SAMPLES) {
					level = 'siege';
					quietRun = 0;
				} else if (quietRun >= RELAX_SAMPLES) {
					level = 'normal';
					activeRun = 0;
				}
			} else { // siege
				if (quietRun >= RELAX_SAMPLES) {
					// Step down one level at a time; the next quiet dwell relaxes
					// further. Never jumps siege -> normal in a single dwell.
					level = 'elevated';
					quietRun = 0;
					overCapRun = 0;
				}
			}

			// Notify after the machine has settled so the observer reads a
			// consistent level. Contained: an observer failure must never
			// stall the posture (it guards the upgrade path).
			if (level !== prev && onTransition !== null) {
				try {
					onTransition(prev, level);
				} catch (err) {
					reportPostureObserverError(err);
				}
			}
		}
	};
}

/**
 * Reduce a per-topic publish-stats Map (`topic -> { m, b }` where `m` is
 * messages-in-window and `b` is bytes-in-window) into per-second rates.
 * Returns the top 5 topics by message rate plus any topics that crossed
 * either threshold.
 *
 * Pure: no I/O, no globals, does not mutate the input. The caller is
 * responsible for clearing the source map after sampling.
 *
 * `deliveriesPerSec` is additive: entries whose stats never carried the
 * egress deliveries dimension read `0`, `messagesPerSec` and `bytesPerSec`
 * keep their meanings, and no threshold reads the new dimension - the
 * over-threshold set does not change.
 *
 * @param {Map<string, { m: number, b: number, d?: number }>} stats
 * @param {number} intervalSec
 * @param {{ topicPublishRatePerSec: number | false, topicPublishBytesPerSec: number | false }} thresholds
 * @returns {{ topPublishers: { topic: string, messagesPerSec: number, bytesPerSec: number, deliveriesPerSec: number }[], overThreshold: { topic: string, messagesPerSec: number, bytesPerSec: number, deliveriesPerSec: number }[] }}
 */
export function computeTopPublishers(stats, intervalSec, thresholds) {
	const topicRates = [];
	const overThreshold = [];
	const msgThreshold = thresholds.topicPublishRatePerSec;
	const byteThreshold = thresholds.topicPublishBytesPerSec;
	for (const [topic, s] of stats) {
		const messagesPerSec = intervalSec > 0 ? s.m / intervalSec : 0;
		const bytesPerSec = intervalSec > 0 ? s.b / intervalSec : 0;
		const deliveriesPerSec = intervalSec > 0 && typeof s.d === 'number' ? s.d / intervalSec : 0;
		const entry = { topic, messagesPerSec, bytesPerSec, deliveriesPerSec };
		topicRates.push(entry);
		const tooManyMsg = msgThreshold !== false && messagesPerSec >= msgThreshold;
		const tooManyBytes = byteThreshold !== false && bytesPerSec >= byteThreshold;
		if (tooManyMsg || tooManyBytes) overThreshold.push(entry);
	}
	topicRates.sort((a, b) => b.messagesPerSec - a.messagesPerSec);
	return { topPublishers: topicRates.slice(0, 5), overThreshold, rates: topicRates };
}

/** Topics a sample window keeps an exact publish-rate record for. */
export const PUBLISH_RATE_TABLE_CAP = 4096;

/** The answer for a topic that published nothing in a window that omitted no topic. */
export const EXACT_ZERO_PUBLISH_RATE = Object.freeze({ messagesPerSec: 0, bytesPerSec: 0, deliveriesPerSec: 0, exact: true });

/**
 * Fold one window's per-topic rates (sorted by message rate, busiest first)
 * into the lookup `pressure.publishRateFor` serves: an exact frozen record
 * for each of the first `cap` topics, and one answer for every other topic.
 * With no topic omitted that answer is an exact zero, since a topic absent
 * from the window published nothing. Once topics are omitted it is the
 * per-dimension maximum over the omitted topics, marked inexact: it bounds
 * every omitted topic from above, and an idle topic cannot be told apart
 * from an omitted one.
 *
 * Pure: reads the rates, allocates the table and its records, mutates
 * nothing.
 *
 * @param {{ topic: string, messagesPerSec: number, bytesPerSec: number, deliveriesPerSec: number }[]} rates
 * @param {number} [cap]
 * @returns {{ rates: Map<string, Readonly<{ messagesPerSec: number, bytesPerSec: number, deliveriesPerSec: number, exact: boolean }>>, fallback: Readonly<{ messagesPerSec: number, bytesPerSec: number, deliveriesPerSec: number, exact: boolean }> }}
 */
export function buildPublishRateTable(rates, cap = PUBLISH_RATE_TABLE_CAP) {
	const table = new Map();
	const kept = Math.min(rates.length, cap);
	for (let i = 0; i < kept; i++) {
		const r = rates[i];
		table.set(r.topic, Object.freeze({ messagesPerSec: r.messagesPerSec, bytesPerSec: r.bytesPerSec, deliveriesPerSec: r.deliveriesPerSec, exact: true }));
	}
	if (kept === rates.length) return { rates: table, fallback: EXACT_ZERO_PUBLISH_RATE };
	let messagesPerSec = 0;
	let bytesPerSec = 0;
	let deliveriesPerSec = 0;
	for (let i = kept; i < rates.length; i++) {
		const r = rates[i];
		if (r.messagesPerSec > messagesPerSec) messagesPerSec = r.messagesPerSec;
		if (r.bytesPerSec > bytesPerSec) bytesPerSec = r.bytesPerSec;
		if (r.deliveriesPerSec > deliveriesPerSec) deliveriesPerSec = r.deliveriesPerSec;
	}
	return { rates: table, fallback: Object.freeze({ messagesPerSec, bytesPerSec, deliveriesPerSec, exact: false }) };
}

/**
 * Reject anything but a topic string, the same way on every surface.
 * @param {unknown} topic
 */
export function assertPublishRateTopic(topic) {
	if (typeof topic !== 'string') throw new TypeError('pressure.publishRateFor(topic) takes a topic string');
}

/**
 * The `limit` busiest topics of a window and, for each figure, the highest
 * value among the topics left out, which is zero when none was. This is what
 * `pressure.topPublishRates` answers. The table is in message-rate order
 * already, so a call reads it once and no publish or sample does more work.
 *
 * @typedef {{ messagesPerSec: number, bytesPerSec: number, deliveriesPerSec: number }} PublishFigures
 * @param {{ rates: Map<string, Readonly<PublishFigures>> | null, fallback: Readonly<PublishFigures> | null }} window
 * @param {unknown} limit
 * @returns {{ topics: ({ topic: string } & PublishFigures)[], omittedMax: PublishFigures } | null} null before the first window
 */
export function topPublishRates({ rates, fallback }, limit) {
	if (!Number.isInteger(limit) || /** @type {number} */ (limit) < 1) {
		throw new TypeError('pressure.topPublishRates(limit) takes a positive integer');
	}
	if (rates === null || fallback === null) return null;
	const topics = [];
	let { messagesPerSec, bytesPerSec, deliveriesPerSec } = fallback;
	for (const [topic, r] of rates) {
		if (topics.length < /** @type {number} */ (limit)) {
			topics.push({ topic, messagesPerSec: r.messagesPerSec, bytesPerSec: r.bytesPerSec, deliveriesPerSec: r.deliveriesPerSec });
			continue;
		}
		if (r.messagesPerSec > messagesPerSec) messagesPerSec = r.messagesPerSec;
		if (r.bytesPerSec > bytesPerSec) bytesPerSec = r.bytesPerSec;
		if (r.deliveriesPerSec > deliveriesPerSec) deliveriesPerSec = r.deliveriesPerSec;
	}
	return { topics, omittedMax: { messagesPerSec, bytesPerSec, deliveriesPerSec } };
}

/**
 * The per-topic lookups on a surface that runs no pressure sampler: they check
 * their argument and answer null, as there is never a completed window.
 * Non-enumerable, as in production.
 */
export const NO_SAMPLER_PUBLISH_RATES = Object.freeze({
	publishRateFor: {
		/** @param {unknown} topic @returns {null} */
		value(topic) {
			assertPublishRateTopic(topic);
			return null;
		}
	},
	topPublishRates: {
		/** @param {unknown} limit */
		value: (limit) => topPublishRates({ rates: null, fallback: null }, limit)
	}
});
