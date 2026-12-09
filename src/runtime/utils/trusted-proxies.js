/**
 * Trusted-proxy allowlist matching and proxy-aware client-IP resolution.
 *
 * A listed socket peer may supply the PROXY-protocol source address. The
 * source must also be listed before accepting its address header. For XFF,
 * each intermediate proxy must be listed up to the configured depth.
 * An unset allowlist uses the configured header position directly.
 *
 * This module is pure (no env, no uWS import) so it is unit-testable;
 * `runtime/handler/config.js` wires the env knobs into it.
 */

import { parseIpLiteral } from './address.js';

/**
 * Longest a non-XFF address header may be before it stops being an address.
 * The widest real spelling (expanded IPv6, brackets, port, zone id) is under
 * 90 characters.
 */
const MAX_ADDRESS_HEADER_LENGTH = 128;

/**
 * Bound on the X-Forwarded-For value that is parsed.
 *
 * Far larger than the single-address headers because this one legitimately
 * chains: every hop appends, so a long path is normal traffic rather than an
 * attack. Over the bound the HEAD is dropped, never the tail - see the resolver.
 */
const MAX_XFF_LENGTH = 8192;

/**
 * Return a copy of `value` that does not retain the header it came from.
 *
 * `split()` and `trim()` hand back a V8 SlicedString for anything 13
 * characters or longer, and a SlicedString keeps its PARENT alive. The client
 * IP derived from a multi-kilobyte header is therefore a small string holding
 * the whole header, and storing it as a rate-limit key pins that header for
 * the entry's lifetime - measured, 10,000 entries retained ~40 MB per worker
 * instead of the ~2 MB the entry cap implies, with the documented 128-character
 * key bound doing nothing about it because the bound counts characters and the
 * cost is in the parent.
 *
 * Concatenating and re-slicing forces a fresh, compact backing string, so what
 * survives is the address and nothing else. Only reached on the configured
 * address-header path; the default `getRemoteAddressAsText()` value is already
 * a standalone string and pays none of this.
 *
 * @param {string} value
 * @returns {string}
 */
function detachFromHeader(value) {
	if (value.length < 13) return value; // V8 copies these outright
	return (' ' + value).slice(1);
}

/**
 * Convert an 8-hextet IPv6 array into a 128-bit unsigned BigInt.
 * @param {number[]} hextets
 * @returns {bigint}
 */
function hextetsToBigInt(hextets) {
	let out = 0n;
	for (let i = 0; i < 8; i++) {
		out = (out << 16n) | BigInt(hextets[i]);
	}
	return out;
}

/**
 * Canonicalize a single IP address string when it parses as a valid IP
 * literal: all IPv4-mapped IPv6 spellings unwrap to canonical dotted-quad
 * IPv4 (`1.2.3.4`), pure IPv6 addresses normalize per RFC 5952, and brackets
 * plus valid `:port` suffixes are stripped. Non-address values are returned
 * unchanged.
 *
 * @param {string} value
 * @returns {string}
 */
function canonicalizeAddress(value) {
	if (!value) return value;
	const parsed = parseIpLiteral(value.trim(), true);
	return parsed === null ? value : parsed.canonical;
}

/**
 * Normalize one `X-Forwarded-For` hop before allowlist matching and return.
 *
 * - IPv4 with optional trailing decimal port (`a.b.c.d:port`, 0-65535) strips
 *   `:port` only when the host parses as IPv4.
 * - All IPv4-mapped IPv6 forms (`::ffff:a.b.c.d`, `::ffff:0102:0304`,
 *   `0000:0000:0000:0000:0000:ffff:0102:0304`, mixed case, and bracketed with
 *   optional `:port`) canonicalize to dotted-quad IPv4 (`a.b.c.d`).
 * - Pure IPv6 literals (bare, expanded, compressed, bracketed with optional
 *   `:port`, and non-mapped zone-scoped) strip brackets/port and normalize per
 *   RFC 5952 (`0000:...:0001` -> `::1`).
 * - Non-address tokens (such as `"unknown"` or obfuscated identifiers) and
 *   malformed literals are returned trimmed verbatim. Non-address tokens do
 *   not match `TRUSTED_PROXIES` and stop the walk as unlisted so an upstream
 *   hop never skips past an unverified `"unknown"` entry.
 *
 * @param {string} raw
 * @returns {string}
 */
function normalizeXffEntry(raw) {
	const entry = raw.trim();
	if (!entry) return '';
	const parsed = parseIpLiteral(entry, true);
	return parsed === null ? entry : parsed.canonical;
}

/**
 * Compile a comma-separated allowlist of IPs / CIDR ranges into a matcher.
 * Returns null when the spec is empty. Throws on a malformed entry - the
 * spec comes from boot-time configuration, and a typo that silently drops
 * an entry would fail open or closed unpredictably.
 *
 * @param {string} spec - e.g. "10.0.0.0/8, 172.16.0.5, 2001:db8::/32, ::1"
 * @param {string} [setting] - the setting as the operator spells it
 * @returns {{ match(ip: string): boolean } | null}
 */
export function createTrustedProxyMatcher(spec, setting = 'TRUSTED_PROXIES') {
	const raw = String(spec || '');
	if (raw === '') return null;
	const entries = raw.split(',').map((s) => s.trim()).filter(Boolean);
	// Set to nothing but separators or blanks: the operator meant to restrict
	// trust, and reading it as unset would trust every peer instead.
	if (entries.length === 0) {
		throw new Error(`${setting} is set but names no address or range; list the proxies to trust, or leave it unset`);
	}

	/** @type {Array<{ net: number, mask: number }>} */
	const ipv4 = [];
	/** @type {Array<{ net: bigint, shift: bigint }>} */
	const ipv6 = [];
	for (const entry of entries) {
		const slash = entry.indexOf('/');
		const rawHost = (slash === -1 ? entry : entry.slice(0, slash)).trim();
		const parsed = parseIpLiteral(rawHost, false);
		if (parsed === null) {
			throw new Error(`${setting} entry "${entry}" is not a valid IP address or CIDR range`);
		}
		const maxBits = parsed.family === 4 && !parsed.mapped ? 32 : 128;
		const prefix = slash === -1 ? null : entry.slice(slash + 1);
		let bits = prefix === null ? maxBits : Number(prefix);
		if ((prefix !== null && !/^\d+$/.test(prefix)) || bits > maxBits) {
			throw new Error(`${setting} entry "${entry}" has an invalid prefix length (0-${maxBits})`);
		}
		if (parsed.family === 4 && parsed.mapped) {
			// A mapped /104 and an IPv4 /8 name the same network. Also accept
			// the historical dotted spelling ::ffff:10.0.0.0/8.
			const dotted = rawHost.includes('.');
			if (dotted && bits > 32 && bits < 96) {
				throw new Error(`${setting} entry "${entry}" has an invalid mapped prefix length (0-32 or 96-128)`);
			}
			const legacyDotted = dotted && bits <= 32;
			if (bits >= 96 || legacyDotted) {
				const v4Bits = legacyDotted ? bits : bits - 96;
				const mask = v4Bits === 0 ? 0 : (~0 << (32 - v4Bits)) >>> 0;
				ipv4.push({ mask, net: (parsed.v4 & mask) >>> 0 });
			} else {
				const v6 = (0xffffn << 32n) | BigInt(parsed.v4);
				const shift = BigInt(128 - bits);
				ipv6.push({ shift, net: v6 >> shift });
			}
		} else if (parsed.family === 4) {
			const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
			ipv4.push({ mask, net: (parsed.v4 & mask) >>> 0 });
		} else {
			const v6 = hextetsToBigInt(parsed.hextets);
			const shift = BigInt(128 - bits);
			ipv6.push({ shift, net: v6 >> shift });
		}
	}
	return {
		match(ip) {
			const candidate = String(ip || '').trim();
			if (!candidate) return false;
			const parsed = parseIpLiteral(candidate, true);
			if (parsed === null) return false;
			if (parsed.family === 4) {
				const v4 = parsed.v4;
				for (const rule of ipv4) if (((v4 & rule.mask) >>> 0) === rule.net) return true;
				return false;
			}
			const v6 = hextetsToBigInt(parsed.hextets);
			for (const rule of ipv6) if ((v6 >> rule.shift) === rule.net) return true;
			return false;
		}
	};
}

/**
 * The hop whose address claim may not be believed, or null when every hop
 * that handed the request on is listed (or no list is configured). The
 * socket peer must be listed; and when a PROXY-protocol preamble replaced it
 * as the effective address (`rawIp` differs from `directIp`), so must that
 * source, because the balancer that writes the preamble writes no HTTP
 * header: the header was written further out, by whoever connected to it.
 *
 * @param {{ match(ip: string): boolean } | null} matcher
 * @param {string} rawIp - the effective transport address
 * @param {string} directIp - the socket peer
 * @returns {string | null}
 */
export function untrustedHop(matcher, rawIp, directIp) {
	if (!matcher) return null;
	if (!matcher.match(directIp)) return directIp;
	if (rawIp !== directIp && !matcher.match(rawIp)) return rawIp;
	return null;
}

/**
 * Build the client-IP resolver applying the configured proxy header on top
 * of the socket address, gated on the trusted-proxy allowlist.
 *
 * The returned function keeps the historical contract: it returns a usable
 * address string on ANY input so rate limiting and userData injection never
 * receive undefined. `rawIp` is the effective transport address (the
 * PROXY-protocol address when that is configured and trusted, else the
 * socket peer); `directIp` is always the socket peer. Header trust is
 * decided on who handed the request on (see untrustedHop), never on a
 * forwarded claim, and an untrusted header answers the canonicalized `rawIp`.
 *
 * @param {{
 *   addressHeader: string,
 *   xffDepth: number,
 *   matcher: { match(ip: string): boolean } | null,
 *   onUntrusted?: (refusedIp: string, hop: string) => void
 * }} opts
 * @returns {(rawIp: string, headers: Record<string, string>, directIp?: string) => string}
 */
export function createClientIpResolver({ addressHeader, xffDepth, matcher, onUntrusted }) {
	return function resolveClientIp(rawIp, headers, directIp = rawIp) {
		if (!addressHeader) return canonicalizeAddress(rawIp);
		const value = headers[addressHeader];
		if (!value) return canonicalizeAddress(rawIp);
		const refused = untrustedHop(matcher, rawIp, directIp);
		if (refused !== null) {
			onUntrusted?.(refused, refused === directIp ? 'socket peer' : 'PROXY-protocol source');
			return canonicalizeAddress(rawIp);
		}
		if (addressHeader === 'x-forwarded-for') {
			if (!(xffDepth >= 1)) return canonicalizeAddress(rawIp);
			// TRUNCATE FROM THE HEAD, do not fall back to the socket address.
			//
			// This branch used to answer `rawIp` for anything over the bound, which
			// is the behaviour the comment below this block argues is unacceptable
			// for the other headers: it merges every client behind one proxy into a
			// single rate-limit identity, and a client that can pad the header can
			// therefore force that merge on demand.
			//
			// The tail is the part to keep. Every hop APPENDS to X-Forwarded-For, so
			// the rightmost addresses are the ones infrastructure added and the
			// leftmost is the only region a client controls - which is also why
			// `xffDepth` counts from the right. Cutting the head keeps exactly the
			// addresses the depth selects while bounding the work, where cutting the
			// tail would throw away the only trustworthy end.
			const bounded = value.length > MAX_XFF_LENGTH
				? value.slice(value.length - MAX_XFF_LENGTH)
				: value;
			const addresses = bounded.split(',');
			// Slicing mid-address leaves a partial first element. It is not an
			// address, so it must not be counted when the depth is applied.
			if (bounded.length !== value.length) addresses.shift();
			const available = addresses.length;
			// Work inwards from the trusted header writer. Normalize each hop
			// (stripping IPv4 :port and IPv6 brackets/optional :port, and
			// canonicalizing IPv4-mapped IPv6 and expanded IPv6) before matching
			// and before returning. Only a listed proxy can vouch for the next
			// address; stop at the first unlisted hop, even on a chain shorter
			// than `xffDepth`. Fall back to `rawIp` only when every present entry
			// in a short chain is listed (or an entry is blank).
			if (matcher) {
				const walk = Math.min(xffDepth - 1, available);
				for (let i = 1; i <= walk; i++) {
					const hop = normalizeXffEntry(addresses[available - i]);
					if (!hop) return canonicalizeAddress(rawIp);
					if (!matcher.match(hop)) return detachFromHeader(hop);
				}
				if (xffDepth > available) return canonicalizeAddress(rawIp);
				const target = normalizeXffEntry(addresses[available - xffDepth]);
				return target ? detachFromHeader(target) : canonicalizeAddress(rawIp);
			}
			// Without an allowlist, keep positional selection and fall back to
			// the effective transport address when the chain is too short.
			if (xffDepth > available) return canonicalizeAddress(rawIp);
			const target = normalizeXffEntry(addresses[available - xffDepth]);
			return target ? detachFromHeader(target) : canonicalizeAddress(rawIp);
		}
		// THIS BRANCH REQUIRES A SINGLE HEADER LINE, and gets one. Every
		// configured address header EXCEPT the literal `x-forwarded-for` reaches
		// here - including names that chain by grammar, such as `forwarded`,
		// `via` and `x-original-forwarded-for` - and header collection puts
		// exactly those in the last-line-wins class rather than joining their
		// repeats (utils/request-headers.js keys that class off the configured
		// name, not off the grammar). Widening the comparison above therefore
		// requires widening RESOLVER_CHAIN_HEADER in the same change, or this
		// branch starts receiving joined values again. The requirement is not
		// cosmetic. A proxy that APPENDS
		// rather than overwrites arrives as two lines, and a joined
		// "<client's 130 bytes of padding>, 203.0.113.5" is both over the bound
		// below and leading-truncated - so the resolved address, the rate-limit
		// key and `getClientAddress()` would all be entirely client-authored,
		// which is the opposite of what naming a trusted proxy header is for.
		// A collector that ever comma-joins a configured ADDRESS_HEADER hands
		// this branch that value.
		//
		// TRUNCATE an over-long value; do NOT fall back to the socket address.
		//
		// Nothing bounded the non-XFF headers (`x-real-ip`, `cf-connecting-ip`,
		// `true-client-ip`, ...), so a client could name itself with kilobytes
		// and have that string become a rate-limit identity. But answering
		// `rawIp` for anything over the bound MERGES every client behind one
		// proxy into a single identity, and some of these headers legitimately
		// CHAIN: `x-original-forwarded-for` (ingress-nginx, the GCP external LB)
		// and RFC 7239 `Forwarded` carry every hop, so three IPv6 hops already
		// reach ~121 characters. Measured, thirty distinct clients behind such a
		// header collapsed to one bucket and two thirds of their upgrades were
		// refused. The limiter states the rule this broke: merging distinct
		// clients is a far worse error than failing to merge one client's
		// addresses.
		//
		// Truncation keeps the LEADING address, which is the client's, so
		// distinct clients stay distinct while the stored value stays bounded.
		// Only this branch detaches, and only when it slices: below the bound
		// the header value is already a standalone string from the uWS binding
		// (`request.js` builds it per key), so detaching it there would copy for
		// no reason on every single request.
		if (value.length > MAX_ADDRESS_HEADER_LENGTH) {
			return detachFromHeader(value.slice(0, MAX_ADDRESS_HEADER_LENGTH));
		}
		return canonicalizeAddress(value);
	};
}
