/**
 * Rate-bounded reporting for relay-receive codec failures.
 *
 * A codec that fails on every relayed frame of a 60 Hz topic would otherwise
 * log 60 error events a second per topic per worker. The first failure of a
 * codec and failure kind is reported at once; later ones inside the interval
 * are only counted, and the interval ends with one summary event carrying
 * that count when there was any. The next failure after that opens a new
 * interval. The connection count is taken only for a frame that is reported.
 *
 * `repeated` counts relayed frames whose encode failed and that were not
 * reported on their own. A stateful codec's failing frame may degrade several
 * connections; the summary counts the frame once, not its connections.
 *
 * The same bound serves `wire.json-fallback.unserializable`, with one fixed
 * failure kind per codec: there `repeated` counts publishes that left
 * connections without a JSON form and were not reported on their own.
 */

/** Length of one reporting interval per codec and failure kind. */
export const RELAY_CODEC_REPORT_INTERVAL_MS = 60_000;

/** Bound on tracked codec and failure-kind pairs; the oldest is dropped past it. */
const MAX_TRACKED_RELAY_CODEC_FAILURES = 1024;

/**
 * @param {{
 *   monotonicNow: () => number,
 *   setTimer: (fn: () => void, ms: number) => any,
 *   clearTimer?: (timer: any) => void,
 *   emit: (attributes: { failure: string, capability: string, topic: string | null, connections: number | null, repeated: number }) => void
 * }} deps
 * @returns {((capability: string, failure: string, topic: string, countConnections: () => number) => boolean) & { dispose: () => void }}
 *   the reporter, true when a failure was reported and false when it was only
 *   counted; dispose() cancels every pending summary for a closing server
 */
export function createRelayCodecReporter({ monotonicNow, setTimer, clearTimer, emit }) {
	/** @type {Map<string, { until: number, repeated: number }>} */
	const windows = new Map();
	/** @type {Set<any>} */
	const timers = new Set();
	let disposed = false;
	function reportRelayCodecFailure(capability, failure, topic, countConnections) {
		if (disposed) return false;
		const key = capability + '\0' + failure;
		const at = monotonicNow();
		const open = windows.get(key);
		if (open !== undefined && at < open.until) {
			open.repeated++;
			return false;
		}
		if (open === undefined && windows.size >= MAX_TRACKED_RELAY_CODEC_FAILURES) {
			const oldest = windows.keys().next().value;
			if (oldest !== undefined) windows.delete(oldest);
		}
		const state = { until: at + RELAY_CODEC_REPORT_INTERVAL_MS, repeated: 0 };
		windows.delete(key);
		windows.set(key, state);
		emit({ failure, capability, topic, connections: countConnections(), repeated: 0 });
		if (disposed) return true;
		const timer = setTimer(() => {
			timers.delete(timer);
			if (disposed) return;
			if (windows.get(key) === state) windows.delete(key);
			if (state.repeated > 0) emit({ failure, capability, topic: null, connections: null, repeated: state.repeated });
		}, RELAY_CODEC_REPORT_INTERVAL_MS);
		timers.add(timer);
		if (timer && typeof timer.unref === 'function') timer.unref();
		return true;
	}
	reportRelayCodecFailure.dispose = () => {
		disposed = true;
		for (const timer of timers) clearTimer?.(timer);
		timers.clear();
		windows.clear();
	};
	return reportRelayCodecFailure;
}
