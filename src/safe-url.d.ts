/**
 * SSRF-defence URL validator. Server-side handlers that fetch a
 * user-supplied URL (an outbound webhook, a link-preview, an avatar import)
 * are a server-side request forgery target: an attacker submits a URL
 * pointing at the cloud instance-metadata endpoint (`169.254.169.254`), a
 * loopback admin panel, or an RFC1918 service, and the server fetches it
 * from inside the trust boundary. `isSafeUrl` reports whether the literal
 * URL passes the configured policy; it does not connect to the destination.
 *
 * Pure logic, no `node:dns` import: the synchronous `isSafeUrl` / `checkUrl`
 * classify the literal host (numeric IPs in any encoding are normalised and
 * range-checked; DNS names are classified on their literal text only). The
 * async `checkUrlResolved` classifies a caller-supplied DNS snapshot and
 * returns the validated canonical `addresses` so the caller can pin the
 * outbound socket with `createPinnedLookup` (closing the TOCTOU DNS-rebinding
 * window while preserving `Host` and TLS SNI / certificate verification) and
 * validate each redirect hop with `validateRedirectHop`.
 *
 * Blocked: loopback (`127.0.0.0/8`, `::1`, RFC 6761 `localhost`,
 * `*.localhost`, and `localhost.localdomain`), link-local IPv4 (`169.254.0.0/16`), cloud metadata
 * (`169.254.169.254`, `fd00:ec2::254`, `metadata`, `metadata.goog`,
 * `metadata.google.internal`, `instance-data`, `instance-data.ec2.internal`),
 * RFC1918 (`10/8`, `172.16/12`, `192.168/16`), RFC 6598 CGNAT shared space
 * (`100.64.0.0/10`, incl. Alibaba Cloud's `100.100.100.200` metadata), IETF
 * protocol assignments (`192.0.0.0/24`), RFC 5737 documentation ranges
 * (`192.0.2.0/24`, `198.51.100.0/24`, `203.0.113.0/24`), benchmark
 * (`198.18.0.0/15`), multicast (`224.0.0.0/4`), reserved (`240.0.0.0/4`),
 * unspecified (`0.0.0.0/8`, `::`), IPv6 ULA (`fc00::/7`) and site-local
 * (`fec0::/10`), IPv6 link-local (`fe80::/10`), IPv6 multicast (`ff00::/8`),
 * RFC 6666 discard-only (`100::/64`), RFC 3849 documentation
 * (`2001:db8::/32`), embedded URL userinfo (`user:pass@`, `@`), and
 * IPv4-mapped / compatible / translated IPv6 forms (unwrapped to the embedded
 * IPv4).
 *
 * The IPv4-embedding transition mechanisms are covered the same way: NAT64
 * across all of `64:ff9b::/32` (the span holding the well-known
 * `64:ff9b::/96` from RFC 6052 and the local-use `64:ff9b:1::/48` from RFC
 * 8215, read at all six prefix lengths RFC 6052 defines, since the address text
 * does not record which one produced it - covering the whole `/32` is a
 * fail-closed choice over unassigned space, not a spec requirement, because the
 * RFC permits the well-known prefix only at `/96`), 6to4 (`2002::/16`), and
 * ISATAP (RFC 5214,
 * recognised by its `0000:5efe` / `0200:5efe` interface identifier under any
 * unicast prefix) unwrap to the embedded IPv4 and re-check, while Teredo
 * (`2001::/32`) is blocked outright as `reserved`.
 *
 * Non-http(s) schemes are rejected in every mode. IP-obfuscation evasions
 * (decimal / octal / hex / short-form IPv4, IPv4-mapped IPv6, empty / dot-only
 * hosts, trailing-dot, case) are normalised or rejected before matching.
 *
 * This is the single canonical copy: `svelte-adapter-uws-extensions/safe-url`
 * re-exports it and `svelte-realtime` imports it directly.
 */

/**
 * Policy posture. `strict` (default) blocks every private/loopback/metadata
 * literal and embedded userinfo. `allowlist` additionally requires the host to
 * be in `allow`. `off` is the explicit, reviewable opt-out: it skips the range
 * checks - for an IP literal and, on the `checkUrlResolved` path, for a
 * resolved address too - but still enforces the http(s) scheme gate. Any other
 * value fails closed with `invalid-mode`.
 */
export type SafeUrlMode = 'strict' | 'allowlist' | 'off';

/** One address returned by a custom `resolve` callback (string or `dns.lookup` record). */
export type ResolvedAddressInput = string | { address: string };

export interface SafeUrlOptions {
	/** Policy posture. Defaults to `strict`. Unknown values fail closed with `invalid-mode`. */
	mode?: SafeUrlMode;
	/**
	 * Allowlisted hostnames for `allowlist` mode. Matched case-insensitively
	 * against the URL hostname (trailing dot stripped). The SSRF ranges are
	 * still enforced, so allowlisting a private host does not re-open it.
	 */
	allow?: string[];
	/**
	 * Resolver used by `checkUrlResolved` and `validateRedirectHop` to classify
	 * one DNS snapshot. Returns one address or an array of addresses (strings or
	 * `{ address }` records such as `dns.promises.lookup(h, { all: true })`).
	 * Pass the returned `addresses` to `createPinnedLookup` to pin the
	 * connection to that exact snapshot.
	 */
	resolve?: (hostname: string) => Promise<ResolvedAddressInput | ResolvedAddressInput[]>;
	/**
	 * The deployment's own NAT64 prefix, as `<address>/<length>`
	 * (`'64:ff9b::/96'`, `'64:ff9b:1:a::/96'`, `'2a01:4f8:1::/96'`). Optional,
	 * and only relevant on a NAT64 network. For a Network-Specific Prefix outside
	 * `64:ff9b::/32`, it is REQUIRED for this guard to recognise that the
	 * ordinary-looking IPv6 range carries IPv4.
	 *
	 * Without it the prefix length cannot be recovered from an address, so the
	 * embedded IPv4 is read at all six RFC 6052 lengths and the address is
	 * refused if any reading is private. That is fail-closed but not free: the
	 * readings that do not match the real prefix decode prefix bits and padding
	 * into a phantom IPv4, which lands in a blocked range for roughly a quarter
	 * of public destinations at `/48` and a third at `/32` and `/40`. For a
	 * `/96` sourced from `64:ff9b:1::/48` the subnet id becomes the phantom's
	 * leading octets, so about a quarter of subnet ids refuse every public
	 * destination.
	 *
	 * Declaring the exact prefix takes one reading, which removes both the
	 * over-block and the `0.0.0.0/8` residual. A private embedded address is still
	 * refused.
	 *
	 * DECLARE THE EXACT PREFIX YOUR TRANSLATOR USES. This option is a TRUSTED
	 * ASSERTION about the network. A parseable wrong length in EITHER direction
	 * can turn an address the guard would otherwise refuse into an allowed one: a
	 * shorter declaration reads prefix bits as the destination, while a longer
	 * declaration reads destination and suffix bits. The real length is not
	 * recoverable from the address text, and trying every length would restore the
	 * over-block this option exists to remove. A non-zero suffix proves some
	 * mismatches and is refused, but a clean suffix does not prove the declaration
	 * correct.
	 *
	 * A value that cannot be read (no length, a length other than the six of
	 * RFC 6052, quotes, no address) refuses every destination that would have
	 * passed, with `invalid-nat64-prefix`: for a prefix of your own network
	 * nothing is read without the declaration. White space around the value is
	 * ignored. `undefined`, `null` and a blank string mean the option is not set.
	 *
	 * At `/96`, RFC 6052 also requires bits 64-71 of the prefix itself to be
	 * zero; a `/96` declaration that violates it refuses every destination in
	 * the range rather than none.
	 *
	 * @example
	 * isSafeUrl(url, { nat64Prefix: '64:ff9b::/96' });
	 */
	nat64Prefix?: string;
}

/**
 * Why a URL or address was rejected. Not every function produces every member:
 * `unresolved-host` is reported by `checkUrlResolved` / `validateRedirectHop`
 * when the resolver throws, returns empty, or returns a non-address;
 * `not-allowlisted` only in `allowlist` mode; `not-an-ip` only by
 * `classifyAddress` when handed a non-IP string; `invalid-mode` when
 * `options.mode` is not one of `'strict' | 'allowlist' | 'off'`;
 * `invalid-nat64-prefix` when `options.nat64Prefix` cannot be read; `userinfo`
 * when a URL embeds credentials or an empty `@` authority prefix; and
 * `protocol-downgrade` when `validateRedirectHop` blocks `https:` to `http:`.
 */
export type SafeUrlReason =
	| 'loopback'
	| 'rfc1918'
	| 'link-local'
	| 'metadata'
	| 'ula'
	| 'unspecified'
	| 'cgnat'
	| 'benchmark'
	| 'multicast'
	| 'reserved'
	| 'unresolved-host'
	| 'not-allowlisted'
	| 'bad-scheme'
	| 'parse-error'
	| 'not-an-ip'
	| 'invalid-mode'
	| 'invalid-nat64-prefix'
	| 'userinfo'
	| 'protocol-downgrade';

export interface CheckUrlResult {
	safe: boolean;
	reason?: SafeUrlReason;
}

export interface CheckUrlResolvedResult extends CheckUrlResult {
	/**
	 * Frozen array of validated canonical IP addresses in resolution order,
	 * present when `safe` is `true`, `mode !== 'off'`, and `resolve` was
	 * supplied. Pass to `createPinnedLookup` to close the TOCTOU DNS-rebinding
	 * window.
	 */
	addresses?: readonly string[];
	/**
	 * Normalised lowercase hostname (single trailing dot / IPv6 brackets
	 * stripped) that was validated when `addresses` is present.
	 */
	hostname?: string;
}

export interface PinnedLookupAddress {
	address: string;
	family: 4 | 6;
}

export interface PinnedLookupOptions {
	/**
	 * Optional hostname to bind the lookup to. When set, any lookup for a
	 * different hostname fails closed with `ENOTFOUND` instead of serving the
	 * pinned addresses.
	 */
	hostname?: string;
	/**
	 * Set `true` only when deliberately pinning non-public IP literals (e.g.
	 * alongside `mode: 'off'`). Default `false`: every address is verified
	 * against `classifyAddress` and blocked ranges throw `TypeError`. Any
	 * value but `true` counts as `false`.
	 */
	allowPrivate?: boolean;
	/** Forwarded to `classifyAddress` when `allowPrivate` is not `true`. */
	nat64Prefix?: string;
}

export interface PinnedLookupError extends Error {
	code?: string;
	hostname?: string;
}

export interface PinnedLookupCallOptions {
	family?: number | 'IPv4' | 'IPv6' | undefined;
	all?: boolean | undefined;
	hints?: number | undefined;
	verbatim?: boolean | undefined;
}

export interface PinnedLookupFunction {
	(
		hostname: string,
		callback: (err: PinnedLookupError | null, address: string, family: number) => void
	): void;
	(
		hostname: string,
		family: number,
		callback: (err: PinnedLookupError | null, address: string, family: number) => void
	): void;
	(
		hostname: string,
		options: PinnedLookupCallOptions & { all: true },
		callback: (err: PinnedLookupError | null, addresses: PinnedLookupAddress[]) => void
	): void;
	(
		hostname: string,
		options: PinnedLookupCallOptions | undefined,
		callback: (err: PinnedLookupError | null, address: string, family: number) => void
	): void;
	(
		hostname: string,
		options: PinnedLookupCallOptions | number | undefined,
		callback: (
			err: PinnedLookupError | null,
			address: string | PinnedLookupAddress[],
			family?: number
		) => void
	): void;
}

export interface ValidateRedirectOptions extends SafeUrlOptions {
	/**
	 * Permit an `https:` to `http:` redirect. Default `false` (fails closed
	 * with `protocol-downgrade`), and any value but `true` counts as `false`.
	 */
	allowDowngrade?: boolean;
}

export interface ValidateRedirectResult extends CheckUrlResolvedResult {
	/** Resolved canonical redirect target URL, present when `safe` is `true`. */
	url?: string;
}

/**
 * Boolean SSRF gate. The zero-config default (`isSafeUrl(url)`) runs in
 * `strict` mode and never throws on a malformed URL - a URL that does not
 * parse returns `false`.
 *
 * @example
 * import { isSafeUrl } from 'svelte-adapter-uws/safe-url';
 *
 * if (!isSafeUrl(userWebhookUrl)) {
 *   throw new Error('Webhook URL is not allowed');
 * }
 */
export function isSafeUrl(url: string, options?: SafeUrlOptions): boolean;

/**
 * Validate a URL against the SSRF blocked ranges, returning the reason it
 * was rejected (or `{ safe: true }`). Pure and synchronous: classifies the
 * literal host. `checkUrlResolved` also classifies a DNS snapshot and returns
 * the validated addresses for `createPinnedLookup`.
 */
export function checkUrl(url: string, options?: SafeUrlOptions): CheckUrlResult;

/**
 * Classify a bare IP address literal against the SSRF blocked ranges - the
 * address-level companion to `checkUrl`, for a caller that already holds an
 * address (a resolved DNS result, a proxied forwarded-for hop) rather than a
 * full URL. Returns the blocked reason, or `null` when the input is a real,
 * public IP literal. Accepts every IPv4 encoding and bracketed or bare IPv6
 * (IPv4-mapped and the IPv4-embedding transition forms unwrap and re-check).
 *
 * `options` is consulted for `nat64Prefix` only, which applies to a bare address
 * exactly as it does to a URL - see `SafeUrlOptions.nat64Prefix`, including the
 * warning about declaring a prefix that does not match the network.
 *
 * SECURITY: `null` means "a real public IP literal" and nothing else. A DNS
 * name returns `'not-an-ip'` and a malformed literal returns `'parse-error'`,
 * so a hostname can never masquerade as a safe address - resolve a name first
 * (see `checkUrlResolved`), then classify the address.
 *
 * @example
 * import { classifyAddress } from 'svelte-adapter-uws/safe-url';
 *
 * classifyAddress('169.254.169.254'); // 'metadata'
 * classifyAddress('8.8.8.8');         // null (public)
 * classifyAddress('example.com');     // 'not-an-ip' (never null)
 */
export function classifyAddress(ip: string, options?: SafeUrlOptions): SafeUrlReason | null;

/**
 * Boolean address gate: `true` only when `ip` is a real, public IP literal -
 * the address-level companion to `isSafeUrl`. A private/loopback/metadata
 * address, a malformed literal, and a non-IP string (a DNS name) all return
 * `false`. Equivalent to `classifyAddress(ip) === null`. `options` is
 * consulted for `nat64Prefix` only; the mode and allow-list posture is a URL-level
 * concern and is ignored here.
 */
export function isAddressSafe(ip: string, options?: SafeUrlOptions): boolean;

/**
 * Classify the literal URL and a caller-supplied DNS snapshot. Runs the
 * synchronous literal check first; if that blocks, returns immediately.
 * Otherwise, when `mode !== 'off'` and a `resolve` function is supplied:
 *
 * - For an IP literal, `resolve` is not called and `{ safe: true, addresses, hostname }`
 *   is returned with the canonical literal IP.
 * - For a DNS name, resolves it and validates EVERY returned entry through
 *   `classifyAddress` and canonical IP parsing. A throwing resolver, empty
 *   result, or non-IP entry yields `{ safe: false, reason: 'unresolved-host' }`.
 *   On success returns `{ safe: true, addresses, hostname }` where `addresses`
 *   is a frozen array of canonical IP strings in resolution order.
 *
 * Pass `addresses` (and `hostname`) to `createPinnedLookup` so the outbound
 * transport connects only to those checked addresses, closing the TOCTOU
 * DNS-rebinding window while preserving HTTP `Host` and TLS SNI / certificate
 * verification. Without a resolver, or in `off` mode, returns the literal
 * `checkUrl` result.
 */
export function checkUrlResolved(
	url: string,
	options?: SafeUrlOptions
): Promise<CheckUrlResolvedResult>;

/**
 * Create a Node `dns.lookup`-compatible callback pinned to a pre-validated set
 * of canonical IP addresses (typically `result.addresses` from
 * `checkUrlResolved`). Pass as `{ lookup, agent: false }` to `http.request` /
 * `https.request` / `net.connect` so the connection cannot suffer TOCTOU DNS
 * rebinding while keeping the original hostname for HTTP `Host` and TLS
 * certificate verification.
 *
 * Supports `(hostname, cb)`, `(hostname, family, cb)`, and
 * `(hostname, options, cb)` with both `{ all: true }` and single-address
 * responses. Throws `TypeError` eagerly on empty arrays, non-IP entries, or
 * (unless `options.allowPrivate` is `true`) blocked SSRF ranges.
 *
 * Like `dns.lookup`, the returned function never calls back before it has
 * returned.
 */
export function createPinnedLookup(
	addresses: readonly ResolvedAddressInput[],
	options?: PinnedLookupOptions
): PinnedLookupFunction;

/**
 * Validate one HTTP redirect hop (`fromUrl` -> `location`) against the SSRF
 * policy before following it. Resolves relative and protocol-relative
 * `Location` headers, enforces http(s), blocks `https:` -> `http:` downgrades
 * by default, rejects embedded userinfo, and runs `checkUrlResolved` on the
 * resolved target URL.
 *
 * When safe, returns `{ safe: true, url }` plus `addresses` and `hostname`
 * whenever `resolve` was supplied (and `mode !== 'off'`), ready to pass into
 * `createPinnedLookup` for the next hop.
 */
export function validateRedirectHop(
	fromUrl: string,
	location: string | null | undefined,
	options?: ValidateRedirectOptions
): Promise<ValidateRedirectResult>;
