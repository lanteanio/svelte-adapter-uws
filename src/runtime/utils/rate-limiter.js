// Per-client sliding-window rate limiter, shared by the doors that meter by
// client address: the WebSocket upgrade and the auth preflight endpoint.
//
// One definition rather than one per door. The upgrade limiter accumulated
// several decisions that are not obvious and all needed -
// evict rather than refuse at the entry cap, sample rather than scan, bound the
// key length as well as the entry count - and a second door written by hand
// would have reproduced the shape while missing at least one of them.

import { parseIpLiteral } from './address.js';

// Match the single-address header bound. Use the same key for the
// preflight, upgrade rate and live connection limits.
export const MAX_RATE_KEY_LEN = 128;

/**
 * The bucket one client gets.
 *
 * IPv6 is keyed on its allocation PREFIX, not the full address. A /64 is the
 * smallest block a host is routinely *given* - it is the standard allocation
 * from every major hosting provider and from most residential ISPs - so keying
 * on the /128 lets one ordinary attacker source every request from a fresh
 * address, never share a bucket with itself, and drive the door at full server
 * speed while the limiter records one request per identity. 6to4 is the
 * exception: `2002:V4ADDR::/48` gives one site the whole /48, so it is keyed on
 * /48.
 *
 * IPv4 keeps its full canonical dotted-quad address (unwrapping every
 * IPv4-mapped IPv6 spelling - dotted quad, compressed hex, uWS expanded hex,
 * mixed case, and bracketed-with-port - onto the same bucket), and non-routed
 * or shared-prefix IPv6 addresses keep their full canonical RFC 5952 address
 * (always stripping brackets and valid ephemeral ports):
 *
 * - IPv4-mapped (`::ffff:1.2.3.4`, `::ffff:0102:0304`,
 *   `0000:0000:0000:0000:0000:ffff:0102:0304`, `[::ffff:1.2.3.4]:12345`) is
 *   what an IPv4 client looks like on a dual-stack listener or behind a proxy,
 *   and its /64 is shared by the whole IPv4 internet. Canonicalizing all four
 *   spellings to `1.2.3.4` avoids splitting one client across four buckets
 *   while keeping distinct IPv4 clients separate.
 * - Any non-mapped address whose first four groups are zero - `::1`, `::`,
 *   IPv4-compatible forms - keeps its canonical full address rather than
 *   folding to `/64`.
 * - Shared-prefix ranges (NAT64 `64:ff9b::/32`, Teredo `2001::/32`, link-local
 *   `fe80::/10`) and zone-qualified IPv6 literals keep their full canonical
 *   address (plus `%zone` when present) without brackets or ephemeral ports,
 *   never folding into a global `/64`.
 * - Malformed literals and opaque `ADDRESS_HEADER` tokens are returned
 *   unchanged so crafted inputs cannot collide with a real client's bucket.
 *
 * Merging distinct clients into one bucket is a far worse error than failing
 * to merge one client's addresses, so every uncertain case declines to fold.
 *
 * @param {string} clientIp - resolved client address, or the raw header value
 * @param {number} maxKeyLen - longest key stored
 * @returns {string}
 */
export function rateLimitKey(clientIp, maxKeyLen) {
	// TRUNCATE FIRST. The fold parses, and this runs on every upgrade and every
	// preflight - including the reject path the limiter exists to make cheap. A
	// value longer than the cap is not an address (with `ADDRESS_HEADER` set it
	// is a client-supplied string, and for headers other than X-Forwarded-For
	// nothing bounds its length), so folding it first meant `toLowerCase`, two
	// splits and several regexes over kilobytes of attacker input per request -
	// a CPU amplifier built into the very guard that is supposed to bound one.
	// Real addresses are far below the cap and are unaffected.
	const bounded = clientIp.length > maxKeyLen ? clientIp.slice(0, maxKeyLen) : clientIp;
	const key = foldToPrefix(bounded);
	return key.length > maxKeyLen ? key.slice(0, maxKeyLen) : key;
}

/**
 * The bucket one client address counts in for a limiter that also accepts other
 * keys: the rule of {@link rateLimitKey}, except that a value too long to be an
 * address is returned whole instead of cut.
 *
 * @param {string} value
 * @returns {string}
 */
export function clientBucketKey(value) {
	return value.length > MAX_RATE_KEY_LEN ? value : foldToPrefix(value);
}

/**
 * Canonicalize an IP literal (stripping brackets and valid ephemeral ports,
 * unwrapping IPv4-mapped IPv6 to dotted-quad IPv4, and compressing pure IPv6
 * per RFC 5952) and fold global unicast IPv6 to its allocation prefix.
 *
 * Every valid-IP return path emits a canonical host or prefix, never raw
 * `value` with `:port` or brackets attached.
 *
 * @param {string} value
 * @returns {string}
 */
function foldToPrefix(value) {
	// Fast exit for bare IPv4 and opaque non-address tokens that carry neither
	// a colon (port / IPv6 separator) nor a leading bracket.
	if (value.indexOf(':') === -1 && value.charCodeAt(0) !== 91) return value;

	const parsed = parseIpLiteral(value, true);
	if (parsed === null) return value;

	// IPv4 (including `a.b.c.d:port` and all IPv4-mapped IPv6 forms):
	// canonical dotted quad without port or brackets.
	if (parsed.family === 4) return parsed.canonical;

	// Zone-qualified IPv6 (`fe80::1%eth0`, `[fe80::1%eth0]:54321`,
	// `2001:db8:1:2::1%eth0`): keep canonical address + zone without port or
	// brackets, and never fold into a global /64 bucket.
	if (parsed.zone !== '') return parsed.canonical;

	const h = parsed.hextets;

	// A zero /64 (`::1`, `::`, IPv4-compatible forms) is not a routed
	// allocation prefix; keep the full canonical address (port/brackets stripped).
	if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0) return parsed.canonical;

	// Prefixes where the /64 is SHARED BY UNRELATED CLIENTS, so folding merges
	// people who have nothing to do with each other:
	//
	// - NAT64 (`64:ff9b::/32`, RFC 6052 + the RFC 8215 local-use range): a
	//   server behind a translator sees EVERY IPv4 client as `64:ff9b::a.b.c.d`,
	//   so one bucket would hold the entire translated IPv4 internet and ten
	//   upgrades would lock out every IPv4 user of that deployment.
	// - Teredo (`2001::/32`): the /64 identifies the relay, not the host.
	// - Link-local (`fe80::/10`): one /64 for an entire LAN.
	//
	// Keep the full canonical address (port/brackets stripped) instead of /64.
	if (h[0] === 0x64 && h[1] === 0xff9b) return parsed.canonical;
	if (h[0] === 0x2001 && h[1] === 0) return parsed.canonical;
	if ((h[0] & 0xffc0) === 0xfe80) return parsed.canonical;

	// 6to4 gives one site `2002:V4ADDR::/48`. Folding only the ordinary /64
	// leaves that site 65,536 independently metered subnet buckets.
	if (h[0] === 0x2002) {
		return `${h[0].toString(16)}:${h[1].toString(16)}:${h[2].toString(16)}::`;
	}
	return `${h[0].toString(16)}:${h[1].toString(16)}:${h[2].toString(16)}:${h[3].toString(16)}::`;
}

/**
 * @typedef {object} SlidingWindowLimiter
 * @property {Map<string, { prev: number, curr: number, windowStart: number }>} map
 * @property {(clientIp: string, nowMs: number) => boolean} exceeded
 * @property {(nowMs: number) => void} sweep
 */

/**
 * @param {object} opts
 * @param {number} opts.maxPerWindow - requests admitted per window; `0` disables
 * @param {number} opts.windowMs
 * @param {number} opts.maxEntries - hard cap on tracked identities
 * @param {number} opts.evictionSample - how many entries eviction inspects per pass
 * @param {number} opts.maxKeyLen - longest key stored (see below)
 * @param {() => void} [opts.onEvict] - called once per eviction, for a counter
 * @returns {SlidingWindowLimiter}
 */
export function createSlidingWindowLimiter({
	maxPerWindow,
	windowMs,
	maxEntries,
	evictionSample,
	maxKeyLen,
	onEvict
}) {
	/** @type {Map<string, { prev: number, curr: number, windowStart: number }>} */
	const map = new Map();

	/**
	 * Rotating position for {@link evictOne}, held ACROSS calls.
	 *
	 * This is the whole fix. V8's Map marks a deleted slot with a tombstone and
	 * only compacts when the table rehashes, so at the cap - where every miss
	 * deletes one entry and inserts another - a FRESH iterator must walk an
	 * ever-growing run of tombstones before it reaches the first live entry. A
	 * sample that reads as O(evictionSample) therefore degrades to O(size), and
	 * measured that way it cost 10x more per request at a 10k cap than with the
	 * cap never firing, and 53x at a 50k cap - getting worse as the cap grew,
	 * which is backwards for a bound. Keeping the iterator alive means each
	 * tombstone is stepped over at most once on the way past rather than
	 * re-walked from the head on every insertion.
	 *
	 * @type {Iterator<[string, { prev: number, curr: number, windowStart: number }]> | null}
	 */
	let evictCursor = null;

	/**
	 * Reclaim one slot, preferring the least active identity in the sample.
	 *
	 * The cursor rotates through the table rather than always inspecting the
	 * oldest entries: insertion order puts the longest-lived legitimate clients
	 * first, so sampling from the head would feed exactly the clients worth
	 * keeping to a flood of one-shot identities.
	 */
	function evictOne() {
		/** @type {string | null} */
		let victim = null;
		let victimScore = Infinity;
		let sampled = 0;
		let wrapped = 0;
		// At least one, always. A sample of 0 or a non-number made the loop below
		// never run, so nothing was ever evicted and the entry cap silently
		// stopped bounding the map - the guard's own bound disabled by a
		// misconfigured knob. Not reachable from config today; cheap to make
		// impossible.
		const sampleTarget = Number.isFinite(evictionSample) && evictionSample >= 1
			? Math.floor(evictionSample)
			: 1;
		while (sampled < sampleTarget && wrapped < 2) {
			if (evictCursor === null) {
				evictCursor = map.entries();
				wrapped++;
			}
			const step = evictCursor.next();
			if (step.done) {
				evictCursor = null;
				continue;
			}
			sampled++;
			const [k, e] = step.value;
			const score = e.prev + e.curr;
			if (score < victimScore) { victimScore = score; victim = k; }
		}
		if (victim !== null) {
			map.delete(victim);
			onEvict?.();
		}
	}

	return {
		map,

		/**
		 * Record a request from `clientIp` and report whether it exceeds the
		 * limit. Returns false immediately when the limiter is disabled.
		 *
		 * @param {string} clientIp
		 * @param {number} nowMs
		 * @returns {boolean} true when the request should be REFUSED
		 */
		exceeded(clientIp, nowMs) {
			if (maxPerWindow <= 0) return false;

			// Fold IPv6 to its allocation prefix and bound the key length - see
			// rateLimitKey.
			// The bound is what makes the entry cap bound BYTES and not only
			// count: X-Forwarded-For can legitimately contain an 8 KiB hop chain,
			// which becomes the client's identity when ADDRESS_HEADER is set and
			// TRUSTED_PROXIES is absent. Two values beyond the key bound that share
			// a prefix collapse into one bucket, which makes such a flood
			// rate-limit itself sooner; accepted single-address-header identities
			// fit completely and are never merged by truncation.
			const key = rateLimitKey(clientIp, maxKeyLen);

			let entry = map.get(key);
			if (!entry) {
				// The entry cap is enforced at INSERTION, not only by the periodic
				// sweep: between sweeps a burst of rotating identities would
				// otherwise grow the map unbounded.
				//
				// EVICT, do not refuse. Refusing a new key at the cap looks like the
				// fail-closed choice, but the map is a shared resource: one host
				// rotating a forwarded-for header fills every slot cheaply and every
				// OTHER client - all of them innocent - is refused until the next
				// sweep, turning a slow leak into a total outage. Dropping the least
				// active entry keeps the map bounded while a new client is always
				// admitted; the worst an attacker gains is resetting some other
				// identity's window, which the per-client limit re-establishes on
				// its next request.
				//
				// Sampled from a ROTATING cursor, not from a fresh iterator: a
				// fresh one re-walks the tombstones left by every previous
				// eviction, which turns an O(evictionSample) sample into an
				// O(size) walk and hands back a cheaper amplification than the
				// one being closed. See evictOne.
				if (map.size >= maxEntries) evictOne();
				entry = { prev: 0, curr: 0, windowStart: nowMs };
				map.set(key, entry);
			} else {
				const elapsed = nowMs - entry.windowStart;
				if (elapsed >= 2 * windowMs) {
					entry.prev = 0;
					entry.curr = 0;
					entry.windowStart = nowMs;
				} else if (elapsed >= windowMs) {
					entry.prev = entry.curr;
					entry.curr = 0;
					entry.windowStart = nowMs;
				}
			}

			// Sliding estimate: the previous window's count fades out linearly as
			// the current window progresses. At 0% elapsed prev counts fully; at
			// 100% it contributes nothing and the window rotates next time. This is
			// what stops a client doubling its effective rate by placing requests
			// either side of a fixed-window boundary.
			const elapsed = nowMs - entry.windowStart;
			const estimate = entry.prev * (1 - elapsed / windowMs) + entry.curr;
			if (estimate >= maxPerWindow) return true;
			entry.curr++;
			return false;
		},

		/**
		 * Drop entries idle for two full windows. Cheap to call periodically; the
		 * insertion-time cap is what bounds the map between calls.
		 *
		 * @param {number} nowMs
		 * @returns {void}
		 */
		sweep(nowMs) {
			for (const [key, entry] of map) {
				if (nowMs - entry.windowStart >= 2 * windowMs) map.delete(key);
			}
			// Release the eviction cursor, unconditionally, every sweep.
			//
			// A live Map iterator pins the backing table it was opened on, and
			// every later rehash chains onto that one. This used to release only
			// at `map.size === 0` - a condition a server with ANY resident
			// traffic never reaches - so one burst past the entry cap created a
			// cursor that then retained superseded tables for the life of the
			// worker. Measured at production settings with 300 fresh identities
			// per minute against four resident clients, with `map.size` pinned at
			// 304 the whole time: 10.8 MB at one hour, 178 MB at 24, 372 MB at 48,
			// against a flat 3.8 MB for a limiter that never saw the burst. That
			// is unbounded growth inside the guard whose entire job is to bound
			// memory, reachable by anyone who can open connections.
			//
			// The cost is that the rotation restarts from the head after each
			// sweep, so one eviction per sweep samples the long-lived entries the
			// rotation exists to protect. That is a bounded, periodic weakening of
			// VICTIM CHOICE - which is a heuristic - traded against an unbounded
			// leak, and evictions during a flood vastly outnumber sweeps, so the
			// cursor still rotates for all but the first sample after each one.
			evictCursor = null;
		}
	};
}
