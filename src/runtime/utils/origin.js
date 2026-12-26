import { ADAPTER_ERROR_IDS, adapterErrorMessage } from '../error-registry.js';
import { invalidHost } from './request-target.js';

/**
 * @typedef {Object} OriginCheckContext
 * @property {'*' | 'same-origin' | string[]} allowedOrigins
 * @property {string} [hostHeader]        - lowercased name of a HOST_HEADER env override (e.g. 'x-forwarded-host')
 * @property {string} [protocolHeader]    - lowercased name of a PROTOCOL_HEADER env override
 * @property {string} [portHeader]        - lowercased name of a PORT_HEADER env override
 * @property {boolean} [directPeerTrusted] - whether the transport peer is trusted to supply proxy headers (defaults to true)
 * @property {string} [pinnedOrigin]      - URL-normalized ORIGIN env value (url.origin); when set, the
 *                                          same-origin branch compares the request Origin against this
 *                                          pin instead of the attacker-controlled Host header
 * @property {boolean} isTls              - true when running under SSLApp
 * @property {boolean} hasUpgradeHook     - true when the user supplied an upgrade handler (used to decide whether to accept Origin-less clients)
 */

/**
 * Plain HTTP(S) origin grammar checked before WHATWG `URL` parsing: `http://`
 * or `https://` followed by a non-empty authority free of path/query/fragment
 * delimiters, backslashes, userinfo `@`, whitespace, and ASCII control
 * characters, with at most a single optional trailing `/`. Checked up front
 * because `new URL()` silently strips leading/trailing C0 controls and internal
 * tabs/newlines, normalizes backslashes and missing scheme slashes, and
 * resolves dot-segment paths (`/.`, `/..`, `/./`) to `/`.
 */
const RAW_HTTP_ORIGIN = /^https?:\/\/([^/?#\\@\s\x00-\x1f\x7f]+)\/?$/i;

/**
 * Canonicalize a single `allowedOrigins` entry when it is a plain `http:` or
 * `https:` origin (lowercasing scheme/host, stripping default ports `:80` and
 * `:443`, and trimming a single trailing `/`). Non-HTTP(S), non-URL, and
 * entries carrying ASCII controls, whitespace, userinfo, non-root or
 * dot-segment paths, backslashes, queries, or fragments are kept verbatim so
 * custom non-browser origins keep working without silently widening malformed
 * entries.
 *
 * @param {string} entry
 * @returns {string}
 */
function canonicalizeOriginEntry(entry) {
	if (typeof entry !== 'string') return entry;
	const match = RAW_HTTP_ORIGIN.exec(entry);
	if (!match || match[1].endsWith(':')) return entry;
	try {
		const parsed = new URL(entry);
		if (
			(parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
			parsed.username === '' &&
			parsed.password === '' &&
			parsed.pathname === '/' &&
			parsed.search === '' &&
			parsed.hash === ''
		) {
			return parsed.origin;
		}
	} catch {
		// Non-URL / custom non-browser Origin string: preserve verbatim.
	}
	return entry;
}

/**
 * Canonicalize an `allowedOrigins` policy once at startup. Wildcard (`'*'`),
 * `'same-origin'`, and non-array values are returned unchanged; array
 * allowlists return a new array with HTTP(S) origin entries normalized to
 * their serialized `URL.origin` form.
 *
 * @template {'*' | 'same-origin' | string[]} T
 * @param {T} allowedOrigins
 * @returns {T}
 */
export function canonicalizeAllowedOrigins(allowedOrigins) {
	if (!Array.isArray(allowedOrigins)) return allowedOrigins;
	return /** @type {T} */ (allowedOrigins.map(canonicalizeOriginEntry));
}

/**
 * The canonical form of each allowlist, so that a check parses no entry.
 * @type {WeakMap<string[], string[]>}
 */
const canonicalLists = new WeakMap();

/**
 * Decide whether a WebSocket upgrade request's Origin should be accepted
 * under the configured policy.
 *
 * Returns `true` when:
 *   - allowedOrigins is '*' (wildcard accepts everything)
 *   - the request has no Origin header AND an upgrade hook is configured
 *     (the hook can authenticate non-browser clients itself)
 *   - allowedOrigins is 'same-origin' AND the Origin matches the pinned
 *     ORIGIN env (`ctx.pinnedOrigin`, URL-normalized scheme+host+port) when
 *     one is configured, else the request's host (PROTOCOL_HEADER /
 *     HOST_HEADER / PORT_HEADER overrides applied; default ports stripped
 *     to allow port-omitted Host comparisons)
 *   - allowedOrigins is an array AND the Origin is a member
 *
 * Returns `false` otherwise. Malformed Origin headers (URL parse failure)
 * are rejected.
 *
 * Pure with respect to inputs - no I/O, no globals. A list of origins is
 * canonicalized at its first check, so do not change it afterwards. The
 * env-driven header-name overrides and TLS state are passed via `ctx` so
 * the function is unit-testable and benchable.
 *
 * @param {string | undefined} reqOrigin - The request's Origin header value, if any
 * @param {Record<string, string>} headers - All request headers (lowercased keys)
 * @param {OriginCheckContext} ctx
 * @returns {boolean}
 */
export function isOriginAllowed(reqOrigin, headers, ctx) {
	if (ctx.allowedOrigins === '*') return true;
	if (!reqOrigin) return ctx.hasUpgradeHook;
	if (ctx.allowedOrigins === 'same-origin') {
		// A configured ORIGIN env is the authoritative pin (the deployment's
		// canonical public origin): compare against it and never against the
		// Host header, which a non-browser client controls. The pin is a
		// serialized origin already, so only the exact serialized header equals
		// it and nothing has to be parsed.
		if (ctx.pinnedOrigin) return reqOrigin === ctx.pinnedOrigin && reqOrigin.startsWith('http');
		try {
			const trustProxyHeaders = ctx.directPeerTrusted !== false;
			const requestHost = (trustProxyHeaders && ctx.hostHeader && headers[ctx.hostHeader]) || headers['host'];
			// A value that is not an authority names no host to be the same
			// origin as, and the port merge below would otherwise tidy some of
			// them (`a:80:`) into one.
			if (!requestHost || invalidHost(requestHost)) return false;
			const claimed = trustProxyHeaders && ctx.protocolHeader ? headers[ctx.protocolHeader] : undefined;
			const requestScheme = originScheme(claimed, ctx.isTls);
			if (!requestScheme) return false;
			// Merge PORT_HEADER into the host the same way get_origin() does,
			// so proxies that split host/port across headers still match.
			const requestPort = trustProxyHeaders && ctx.portHeader ? headers[ctx.portHeader] : undefined;
			let expectedHost = requestPort ? withPort(requestHost, requestPort) : requestHost;
			if (!expectedHost) return false;
			expectedHost = expectedHost.toLowerCase();
			// Strip the default port so "example.com" matches "example.com:443"
			// (URL.host omits the port when it is the default for the scheme).
			// Anchored to the end: an unanchored strip would eat the ':80' inside
			// 'example.com:8080'.
			const defaultPort = requestScheme === 'https' ? ':443' : ':80';
			if (expectedHost.endsWith(defaultPort)) expectedHost = expectedHost.slice(0, -defaultPort.length);
			// Compared as text first, so a foreign origin is not parsed. What is
			// equal must still be a serialized origin: no userinfo, trailing
			// slash, path, query, fragment, whitespace or redundant default port.
			return reqOrigin === requestScheme + '://' + expectedHost && new URL(reqOrigin).origin === reqOrigin;
		} catch {
			return false;
		}
	}
	if (Array.isArray(ctx.allowedOrigins)) {
		let list = canonicalLists.get(ctx.allowedOrigins);
		if (list === undefined) {
			list = canonicalizeAllowedOrigins(ctx.allowedOrigins);
			canonicalLists.set(ctx.allowedOrigins, list);
		}
		return list.includes(reqOrigin);
	}
	return false;
}

/**
 * CSRF defense for the authenticate POST endpoint. The endpoint accepts
 * session cookies and runs the user's `authenticate` hook (which may refresh
 * cookies, write audit log entries, or bump per-user rate-limit counters).
 * Without an origin-side guard, an attacker page from a third-party origin
 * can issue a credentialed `fetch(..., { credentials: 'include' })` and the
 * victim's cookie rides along, executing those side effects on the victim's
 * behalf.
 *
 * Rejects immediately when:
 *   - `Sec-Fetch-Site` is `cross-site`, even when `x-requested-with` is set.
 *   - `Origin` is present and does not satisfy the configured `allowedOrigins`
 *     policy via `isOriginAllowed` (with `hasUpgradeHook: false`), even when
 *     `x-requested-with` or `Sec-Fetch-Site: same-origin` is set.
 *
 * When `Origin` is absent and `Sec-Fetch-Site` is not `cross-site`, returns
 * `true` when:
 *   - `Sec-Fetch-Site: same-origin` is present, OR
 *   - `Sec-Fetch-Site` is absent and `x-requested-with: XMLHttpRequest` is
 *     present (fallback signal for the adapter client and legacy browsers).
 *
 * With `required` false, for native (non-browser) clients, a request without an
 * `Origin` passes unless `Sec-Fetch-Site` is `cross-site`. One that names an
 * `Origin` comes from a page: the policy alone decides, and an origin it lists
 * may be cross-site.
 *
 * @param {Record<string, string | undefined>} headers - request headers (lowercased keys)
 * @param {OriginCheckContext} originCtx - same shape consumed by `isOriginAllowed`
 * @param {boolean} [required]
 * @returns {boolean}
 */
export function isAuthOriginAccepted(headers, originCtx, required = true) {
	const sfs = (headers['sec-fetch-site'] || '').trim().toLowerCase();
	if (sfs === 'cross-site' && (required || headers['origin'] === undefined)) return false;

	if (headers['origin'] !== undefined) {
		return isOriginAllowed(headers['origin'], /** @type {Record<string, string>} */ (headers), {
			allowedOrigins: originCtx.allowedOrigins,
			hostHeader: originCtx.hostHeader,
			protocolHeader: originCtx.protocolHeader,
			portHeader: originCtx.portHeader,
			directPeerTrusted: originCtx.directPeerTrusted,
			pinnedOrigin: originCtx.pinnedOrigin,
			isTls: originCtx.isTls,
			hasUpgradeHook: false
		});
	}

	if (!required || originCtx.allowedOrigins === '*') return true;
	if (sfs === 'same-origin') return true;
	if (sfs !== '') return false;
	const xrw = (headers['x-requested-with'] || '').trim().toLowerCase();
	return xrw === 'xmlhttprequest';
}

/**
 * @typedef {Object} SafeOriginConfigInput
 * @property {string | string[]} allowedOrigins - resolved value (default 'same-origin')
 * @property {boolean} hasOriginEnv             - true when ORIGIN env is set
 * @property {boolean} hasHostHeader            - true when HOST_HEADER env is set
 * @property {boolean} isTls                    - true when running under SSLApp
 * @property {boolean} hasUpgradeHook           - true when the user supplied an upgrade handler
 * @property {boolean} optOut                   - explicit opt-out for the misconfig case
 * @property {string} [envPrefix]               - the adapter's `envPrefix`, '' when unset
 */

/**
 * Detect the misconfig "same-origin policy on a public-internet listener
 * with no fronting trust." When `allowedOrigins` is `'same-origin'`, the
 * server compares the request's `Origin` header to its `Host` header. If
 * the deployment terminates TLS itself (SSL_CERT) OR sits behind a proxy
 * that pins those values via a fixed `ORIGIN` env or a trusted
 * `HOST_HEADER`, the comparison is meaningful. Without any of those, both
 * inputs are attacker-controlled and the comparison passes for any
 * non-browser scripted client. When a user `upgrade` hook is present, that
 * hook is the real authentication boundary and the misconfig is harmless;
 * otherwise it leaves the WebSocket fully open.
 *
 * Returns `null` when the configuration is safe. Returns a human-readable
 * error message describing the missing pieces when the misconfig is
 * detected and `optOut` is false. Callers throw the message at startup so
 * the misconfig cannot reach production unnoticed.
 *
 * @param {SafeOriginConfigInput} input
 * @returns {string | null}
 */
export function describeUnsafeSameOriginConfig(input) {
	if (input.allowedOrigins !== 'same-origin') return null;
	if (input.hasOriginEnv || input.hasHostHeader || input.isTls || input.hasUpgradeHook) return null;
	if (input.optOut) return null;
	// Every setting is named as the operator sets it.
	const p = input.envPrefix ?? '';
	return adapterErrorMessage(ADAPTER_ERROR_IDS.ORIGIN_HOST_PIN,
		`${p}ORIGIN env unset, ${p}HOST_HEADER env unset, no ` +
		`${p}SSL_CERT/${p}SSL_KEY for native TLS, and no upgrade() hook to authenticate ` +
		'non-browser clients. The same-origin check then compares two ' +
		'attacker-controlled headers (Origin vs Host) and trivially passes for ' +
		'any non-browser scripted client. Resolve with one of:\n' +
		`  - ${p}ORIGIN=https://example.com (behind a TLS proxy, with ${p}ADDRESS_HEADER=x-forwarded-for and ${p}TRUSTED_PROXIES=<proxy-ip>)\n` +
		`  - ${p}SSL_CERT + ${p}SSL_KEY for native TLS (no proxy needed)\n` +
		`  - ${p}PROTOCOL_HEADER=x-forwarded-proto + ${p}HOST_HEADER=x-forwarded-host (only for apps serving several host names behind a proxy that refuses every other host name; see docs/proxies.md)\n` +
		'  - export an upgrade() hook from hooks.ws.{js,ts} that authenticates the connection itself\n' +
		'  - allowedOrigins: [...] with an explicit allowlist\n' +
		"Apps that have audited this and want the previous warn-only behavior can pass " +
		'`websocket.unsafeSameOriginWithoutHostPin: true` in the adapter options ' +
		'(vite.config.ts on SvelteKit 3 or consolidated SvelteKit 2, svelte.config.js on legacy SvelteKit 2).'
	);
}

/**
 * @typedef {Object} OriginSource
 * @property {boolean} isTls          - true when running under SSLApp
 * @property {string} protocolHeader  - lowercased PROTOCOL_HEADER name, '' when unset
 * @property {string} hostHeader      - lowercased HOST_HEADER name, '' when unset
 * @property {string} portHeader      - lowercased PORT_HEADER name, '' when unset
 */

/**
 * A proxy sends a literal scheme token. Apply the same case folding
 * to request URLs and WebSocket origin comparisons.
 * @param {string | undefined} claimed
 * @param {boolean} isTls
 */
function originScheme(claimed, isTls) {
	if (!claimed) return isTls ? 'https' : 'http';
	const scheme = claimed.toLowerCase();
	return scheme === 'http' || scheme === 'https' ? scheme : null;
}

const PORT = /^[0-9]+$/;

/**
 * A header value that cannot be part of the request's origin. Names the
 * header and what it must carry, never the value: the value is the client's,
 * or a proxy's the operator needs to fix.
 */
export class OriginHeaderError extends Error {
	/** @param {string} header @param {string} expected */
	constructor(header, expected) {
		super(`The ${header} header must carry ${expected}.`);
		this.name = 'OriginHeaderError';
		this.header = header;
	}
}

/**
 * The origin a request URL is built on when no ORIGIN is configured: the
 * listener's scheme or PROTOCOL_HEADER's, and the authority of the Host header
 * or of HOST_HEADER and PORT_HEADER.
 *
 * Throws an {@link OriginHeaderError} for a value that cannot be part of an
 * origin, and callers answer that 400. The host is held to the authority
 * grammar and the port to digits because the result is concatenated with the
 * request target: anything else in either could end the authority early and
 * put its own path, query or fragment in front of the one that was routed.
 *
 * @param {Record<string, string>} headers
 * @param {OriginSource} source
 * @returns {string}
 */
export function originFromHeaders(headers, source) {
	const protocol = originScheme(source.protocolHeader && headers[source.protocolHeader], source.isTls);
	if (!protocol) {
		throw new OriginHeaderError(source.protocolHeader, "'http' or 'https'");
	}

	const hostName = source.hostHeader && headers[source.hostHeader] ? source.hostHeader : 'host';
	const host = headers[hostName];
	if (!host || invalidHost(host)) {
		throw new OriginHeaderError(hostName, 'a host and an optional port');
	}

	const port = source.portHeader ? headers[source.portHeader] : undefined;
	if (!port) return `${protocol}://${host}`;
	const authority = withPort(host, port);
	if (!authority) throw new OriginHeaderError(source.portHeader, 'a port number from 0 to 65535');
	return `${protocol}://${authority}`;
}

/**
 * The host with PORT_HEADER's port in place of its own. The Host header often
 * carries one, e.g. "example.com:3000", and an empty one ("example.com:") is
 * replaced too. Shared by the origin and the Origin comparison, so the two
 * merge PORT_HEADER alike. Returns null for a non-decimal or out-of-range port.
 *
 * @param {string} host
 * @param {string} port
 */
function withPort(host, port) {
	// Convert only decimal digits, including padded defaults and port zero.
	if (!PORT.test(port)) return null;
	const number = Number(port);
	if (number > 65535) return null;
	return host.replace(/:[0-9]*$/, '') + ':' + number;
}

/**
 * The setting that configured a refused header, spelled as the operator sets
 * it, or null when there is no proxy to blame: the Host header itself is the
 * client's, even where HOST_HEADER names it.
 *
 * @param {string} header - `OriginHeaderError.header`
 * @param {OriginSource} source
 * @param {string} envPrefix - the adapter's `envPrefix`, '' when unset
 * @returns {string | null}
 */
export function refusedHeaderSetting(header, source, envPrefix) {
	if (header === 'host') return null;
	if (header === source.protocolHeader) return envPrefix + 'PROTOCOL_HEADER';
	if (header === source.hostHeader) return envPrefix + 'HOST_HEADER';
	if (header === source.portHeader) return envPrefix + 'PORT_HEADER';
	return null;
}
