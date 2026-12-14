import { WS_HELLO_RATE } from './ws-symbols.js';

/**
 * Built-in runtime and shipped-plugin capability tokens.
 * Server-registered custom wire codecs are promoted dynamically via
 * `capCounts.markKnown(cap)` and bypass unknown-capability limits as well.
 */
export const KNOWN_CAPABILITIES = new Set([
	'batch',
	'lease',
	'batch.hoist:1',
	'cellsnap.protocol:1',
	'crdt.protocol:1',
	'crdt.update:1',
	'cursor.move:1',
	'cursor.protocol:2',
	'cursor.protocol:3',
	'cursor.protocol:4',
	'cursor.protocol:5',
	'game.fanout:1',
	'game:1',
	'hello.ok:1',
	'lantean.reliable:1',
	'liveness:1',
	'presence.protocol:1',
	'relay.resync:1',
	'seq.epoch:1',
	'smooth.command:1',
	'smooth.command:2',
	'smooth.protocol:1',
	'unsubscribe-batch',
	'wire.id.batch:1',
	'wire.ingress:1',
	'wire.noseq:1'
]);

/** Max total capability tokens accepted per socket. */
export const MAX_HELLO_CAPS = 64;
/** Max unregistered custom capability tokens accepted per socket. */
export const MAX_UNKNOWN_CAPS_PER_SOCKET = 8;
/** Max distinct unregistered capability tokens tracked across the worker. */
export const MAX_GLOBAL_UNKNOWN_CAPS = 256;
/** Max character length of any unregistered capability token. */
export const MAX_HELLO_CAP_LENGTH = 64;
/** Sliding window (ms) for repeated hello frames on one connection. */
export const HELLO_RATE_WINDOW_MS = 10_000;
/** Max hello frames accepted per connection within one window. */
export const MAX_HELLO_PER_WINDOW = 8;
/** Lifetime cap on hello frames accepted per connection. */
export const MAX_HELLO_PER_CONNECTION = 32;

/**
 * Printable ASCII token without whitespace (`0x21..0x7E`), bounded length.
 * @param {string} cap
 * @returns {boolean}
 */
function isValidUnknownCap(cap) {
	const len = cap.length;
	if (len === 0 || len > MAX_HELLO_CAP_LENGTH) return false;
	for (let i = 0; i < len; i++) {
		const c = cap.charCodeAt(i);
		if (c < 0x21 || c > 0x7e) return false;
	}
	return true;
}

/**
 * Filter a client-supplied `hello.caps` array before inserting into `WS_CAPS`
 * and process-global `capCounts`. Known runtime/plugin capabilities and
 * server-registered codecs are prioritized first (so noise cannot crowd them
 * out); unregistered custom capabilities are bounded per socket, by length,
 * and by worker-wide distinct count so untrusted clients cannot pin unbounded
 * strings in `capCounts`.
 *
 * @param {unknown[]} rawCaps
 * @param {{ has(cap: string): boolean, readonly unknownSize?: number } | null | undefined} capCounts
 * @param {((cap: string) => boolean) | null | undefined} isRegisteredCodec
 * @param {Set<string> | null | undefined} [prevCaps]
 * @returns {Set<string>}
 */
export function filterHelloCaps(rawCaps, capCounts, isRegisteredCodec, prevCaps) {
	/** @type {Set<string>} */
	const caps = new Set();
	/** @type {string[]} */
	const unknownCandidates = [];
	const hasReg = typeof isRegisteredCodec === 'function';

	// Pass 1: admit all known and server-registered capabilities first.
	for (let i = 0; i < rawCaps.length; i++) {
		const raw = rawCaps[i];
		if (typeof raw !== 'string') continue;
		if (KNOWN_CAPABILITIES.has(raw) || (hasReg && isRegisteredCodec(raw))) {
			if (caps.size < MAX_HELLO_CAPS) caps.add(raw);
		} else if (unknownCandidates.length < MAX_UNKNOWN_CAPS_PER_SOCKET && isValidUnknownCap(raw)) {
			unknownCandidates.push(raw);
		}
	}

	// Pass 2: admit bounded unregistered capabilities (for custom wire codecs not yet registered).
	let unknownAdded = 0;
	let globalUnknown = capCounts && typeof capCounts.unknownSize === 'number' ? capCounts.unknownSize : 0;
	for (let i = 0; i < unknownCandidates.length; i++) {
		if (caps.size >= MAX_HELLO_CAPS || unknownAdded >= MAX_UNKNOWN_CAPS_PER_SOCKET) break;
		const cap = unknownCandidates[i];
		if (caps.has(cap)) continue;
		const alreadyTracked = Boolean(prevCaps?.has(cap) || capCounts?.has(cap));
		if (!alreadyTracked) {
			if (globalUnknown >= MAX_GLOBAL_UNKNOWN_CAPS) continue;
			globalUnknown++;
		}
		caps.add(cap);
		unknownAdded++;
	}

	return caps;
}

/**
 * Rate-limit repeated `hello` frames on a single connection so a peer cannot
 * thrash `capCounts` or cohort migrations in a tight loop. Uses own-property
 * slot isolation on `WS_HELLO_RATE`.
 *
 * @param {any} userData
 * @param {number} nowMs
 * @returns {boolean}
 */
export function allowHelloFrame(userData, nowMs) {
	if (!userData || typeof userData !== 'object') return false;
	let slot = Object.hasOwn(userData, WS_HELLO_RATE) ? userData[WS_HELLO_RATE] : undefined;
	if (!slot || typeof slot !== 'object') {
		slot = { windowStart: nowMs, windowCount: 0, totalCount: 0 };
		userData[WS_HELLO_RATE] = slot;
	}
	if (slot.totalCount >= MAX_HELLO_PER_CONNECTION) return false;
	if (nowMs < slot.windowStart || nowMs - slot.windowStart >= HELLO_RATE_WINDOW_MS) {
		slot.windowStart = nowMs;
		slot.windowCount = 0;
	}
	if (slot.windowCount >= MAX_HELLO_PER_WINDOW) return false;
	slot.windowCount++;
	slot.totalCount++;
	return true;
}
