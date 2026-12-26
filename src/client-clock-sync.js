/**
 * Demand-driven transport-level clock sync over provisional `liveness:1`.
 *
 * Pure and tree-shakeable (omitted from `package.json` `sideEffects`): bundles
 * that never subscribe a clock (plain `connect()`, `status`, `on`, `crud`) drop
 * this module completely and send zero clock-sync probes.
 *
 * When at least one subscriber is active on a `liveness:1`-negotiated socket,
 * runs a 3-probe 100 ms initial burst followed by a 5 s steady refresh using
 * 9-byte binary `0x05` pings (`[0x05][c:f64 BE]`). Accepts both 17-byte binary
 * `0x05` pongs (`[0x05][c:f64 BE][s:f64 BE]`) and JSON timestamped liveness
 * replies (`{"type":"liveness","c":...,"s":...}`), feeding `clock.seed(s, c, recvMono)`.
 * Falls back gracefully when a server does not echo `0x05`.
 *
 * @module svelte-adapter-uws/client-clock-sync
 */

import { ensureConnection, connectionFollowers, withClockSync } from './client-connection.js';
import { monotonicNow, setTimer, clearTimer } from './client-runtime.js';
import { WIRE_CLOCK_SYNC_TAG, buildClockSyncPing, parseClockSyncPong } from './runtime/wire.js';

const SOCKET_OPEN = 1;
const BURST_PROBES = 3;
const BURST_INTERVAL_MS = 100;
const STEADY_INTERVAL_MS = 5000;

/**
 * Create a per-connection clock-sync controller.
 *
 * @param {() => { readyState: number, send: (data: Uint8Array) => void } | null} getSocket
 * @param {() => boolean} isLivenessSupported
 * @param {{ now?: () => number, burstCount?: number, burstIntervalMs?: number, steadyIntervalMs?: number }} [options]
 */
export function createClockSync(getSocket, isLivenessSupported, options) {
	const clockNow = options?.now ?? monotonicNow;
	const burstCount = options?.burstCount ?? BURST_PROBES;
	const burstIntervalMs = options?.burstIntervalMs ?? BURST_INTERVAL_MS;
	const steadyIntervalMs = options?.steadyIntervalMs ?? STEADY_INTERVAL_MS;

	/** @type {Set<{ clock: { seed: (serverT: number, sendMono: number, recvMono: number) => void } }>} */
	const entries = new Set();
	/** @type {ReturnType<typeof setTimer> | null} */
	let timer = null;
	let burstRemaining = 0;
	let running = false;

	function stopTimers() {
		if (timer !== null) {
			clearTimer(timer);
			timer = null;
		}
		running = false;
		burstRemaining = 0;
	}

	function sendPing() {
		const sock = getSocket();
		if (!sock || sock.readyState !== SOCKET_OPEN || !isLivenessSupported()) {
			stopTimers();
			return false;
		}
		const c = clockNow();
		if (typeof c !== 'number' || !Number.isFinite(c)) {
			stopTimers();
			return false;
		}
		try {
			sock.send(buildClockSyncPing(c));
			return true;
		} catch {
			stopTimers();
			return false;
		}
	}

	function scheduleNext() {
		if (!running || entries.size === 0) {
			stopTimers();
			return;
		}
		const delay = burstRemaining > 0 ? burstIntervalMs : steadyIntervalMs;
		timer = setTimer(() => {
			timer = null;
			if (!running || entries.size === 0) return;
			if (burstRemaining > 0) burstRemaining--;
			if (sendPing()) scheduleNext();
			else stopTimers();
		}, delay);
	}

	function startBurst() {
		if (entries.size === 0 || !isLivenessSupported()) return;
		const sock = getSocket();
		if (!sock || sock.readyState !== SOCKET_OPEN) return;
		stopTimers();
		running = true;
		burstRemaining = burstCount > 1 ? burstCount - 1 : 0;
		if (sendPing()) scheduleNext();
		else stopTimers();
	}

	/**
	 * Feed one validated pong `(c, s)` to every subscribed clock.
	 * @param {number} c
	 * @param {number} s
	 */
	function onPong(c, s) {
		if (entries.size === 0) return;
		if (typeof c !== 'number' || !Number.isFinite(c)) return;
		if (typeof s !== 'number' || !Number.isFinite(s)) return;
		const recvMono = clockNow();
		if (typeof recvMono !== 'number' || !Number.isFinite(recvMono) || recvMono < c) return;
		for (const entry of entries) {
			try { entry.clock.seed(s, c, recvMono); } catch {}
		}
	}

	return {
		/**
		 * Subscribe a clock estimator (`{ seed(serverT, sendMono, recvMono) }`) to
		 * transport clock sync. Returns an idempotent unsubscribe function.
		 * @param {{ seed: (serverT: number, sendMono: number, recvMono: number) => void }} clock
		 * @returns {() => void}
		 */
		subscribe(clock) {
			if (!clock || typeof clock.seed !== 'function') return () => {};
			const entry = { clock };
			entries.add(entry);
			if (!running) startBurst();
			return () => {
				if (!entries.delete(entry)) return;
				if (entries.size === 0) stopTimers();
			};
		},

		/**
		 * Notify that a `liveness` text frame arrived (initial confirmation or
		 * timestamped clock-sync reply).
		 * @param {{ c?: unknown, s?: unknown }} [msg]
		 */
		onLiveness(msg) {
			if (entries.size > 0 && !running) startBurst();
			if (msg && typeof msg.c === 'number' && typeof msg.s === 'number') onPong(msg.c, msg.s);
		},

		/**
		 * Inspect an inbound binary frame; consume `0x05` frames when `liveness:1`
		 * is negotiated and feed valid 17-byte pongs to subscribers.
		 * @param {ArrayBuffer} data
		 * @returns {boolean} true if `liveness:1` is active and the frame had leading byte `0x05`
		 */
		onBinary(data) {
			if (!isLivenessSupported()) return false;
			const bytes = new Uint8Array(data);
			if (bytes.byteLength === 0 || bytes[0] !== WIRE_CLOCK_SYNC_TAG) return false;
			const pong = parseClockSyncPong(bytes);
			if (pong !== null) onPong(pong.c, pong.s);
			return true;
		},

		onPong,

		/** Stop active probe timers when the socket closes or resets. */
		onClose() {
			stopTimers();
		}
	};
}

/**
 * Subscribe a clock estimator to the singleton client connection's demand-driven
 * clock sync, following singleton replacements cleanly.
 *
 * @param {{ seed: (serverT: number, sendMono: number, recvMono: number) => void }} clock
 * @returns {() => void}
 */
export function subscribeClockSync(clock) {
	if (!clock || typeof clock.seed !== 'function') return () => {};
	let active = true;
	/** @type {(() => void) | null} */
	let unsubCurrent = null;
	/** @param {any} connection */
	function attach(connection) {
		if (!active) return;
		unsubCurrent?.();
		unsubCurrent = withClockSync(connection)._clockSync(createClockSync).subscribe(clock);
	}
	connectionFollowers.add(attach);
	attach(ensureConnection());
	return () => {
		if (!active) return;
		active = false;
		connectionFollowers.delete(attach);
		const stop = unsubCurrent;
		unsubCurrent = null;
		stop?.();
	};
}
