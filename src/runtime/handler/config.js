// Substituted by the adapter's build step; free identifiers until then.
/* global WS_ENABLED */
/* global WS_OPTIONS */
/* global BODY_LIMIT_RULES */
/* global ENV_PREFIX */
import uWS from 'svelte-adapter-uws/internal/native';
import { normalizeBodyLimits, requestBodyLimit } from '../utils/body-limits.js';
import { X509Certificate } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { env } from '../env.js';
import { parseTlsCipherPolicy, tlsOptions } from '../utils/tls-policy.js';
import { parseCanonicalHostAliases } from '../utils/canonical-host.js';
import { wsModule } from '../ws-handler-bridge.js';
import { parse_as_bytes, parse_origin, originFromHeaders, OriginHeaderError, refusedHeaderSetting } from '../utils.js';
import { monotonicNow } from '../runtime.js';
import { createTrustedProxyMatcher, createClientIpResolver, untrustedHop } from '../utils/trusted-proxies.js';

export const textDecoder = new TextDecoder();

export const ssl_cert = env('SSL_CERT', '');

export const ssl_key = env('SSL_KEY', '');

export const ssl_cipher_policy = parseTlsCipherPolicy(env('SSL_CIPHER_POLICY', 'aead'), ENV_PREFIX + 'SSL_CIPHER_POLICY');

export const is_tls = !!(ssl_cert && ssl_key);

/**
 * TLS certificate hot-reload. When SSL is configured the server watches the cert
 * directory and, on a renewed cert (certbot / cert-manager), swaps the SNI server
 * name in place so the fresh cert is served WITHOUT re-binding the listen socket
 * or dropping live connections. Default ON when SSL is set (zero-config renewal
 * "just works"); SSL_WATCH=0 opts out. A non-SNI / unmatched-SNI client keeps the
 * boot-time cert until a restart (the uWS default context is not hot-swappable).
 */
export const ssl_watch = is_tls && env('SSL_WATCH', '1') !== '0';

/** Debounce window (ms) coalescing a burst of cert-file writes into one reload. */
const _ssl_debounce_raw = parseInt(env('SSL_RELOAD_DEBOUNCE_MS', '500'), 10);
export const ssl_reload_debounce_ms = Number.isFinite(_ssl_debounce_raw) && _ssl_debounce_raw >= 0
	? _ssl_debounce_raw
	: 500;

/** Optional comma-separated SNI host override; empty = auto-discover from the cert SAN. */
export const ssl_sni_hosts = env('SSL_SNI_HOSTS', '').split(',').map((h) => h.trim().toLowerCase()).filter(Boolean);

const originEnv = env('ORIGIN', undefined);
export const origin = parse_origin(originEnv, ENV_PREFIX + 'ORIGIN');
export const canonical_host_aliases = parseCanonicalHostAliases(env('CANONICAL_HOST_ALIASES', ''), originEnv, ENV_PREFIX);

export const xff_depth = parseInt(env('XFF_DEPTH', '1'), 10);

export const address_header = env('ADDRESS_HEADER', '').toLowerCase();

export const protocol_header = env('PROTOCOL_HEADER', '').toLowerCase();

export const host_header = env('HOST_HEADER', '').toLowerCase();

export const port_header = env('PORT_HEADER', '').toLowerCase();

export const body_size_limit = parse_as_bytes(env('BODY_SIZE_LIMIT', '512K'));
const bodyLimits = normalizeBodyLimits(BODY_LIMIT_RULES);
export const bodyLimitFor = (method, url, ceiling = body_size_limit) => requestBodyLimit(bodyLimits, method, url, Math.min(body_size_limit, ceiling));

/**
 * Trusted-proxy allowlist (comma-separated IPs / CIDR ranges, IPv4 + IPv6).
 * A listed socket peer may provide a PROXY-protocol source. A forwarded
 * HTTP address is accepted only from a listed header writer, including
 * a substituted PROXY-protocol source.
 */
export const trusted_proxies = createTrustedProxyMatcher(env('TRUSTED_PROXIES', ''), ENV_PREFIX + 'TRUSTED_PROXIES');

/**
 * PROXY protocol v2 opt-in. When '1', a PP2 preamble's source address (parsed
 * natively by uWS) replaces the socket address as the effective client
 * address - gated on TRUSTED_PROXIES when that is set, because uWS accepts a
 * PP2 preamble from ANY peer, so an ungated deployment directly reachable by
 * clients would let them spoof their address the same way an ungated
 * ADDRESS_HEADER does.
 */
export const proxy_protocol = env('PROXY_PROTOCOL', '') === '1';

let warnedUntrustedClaim = false;
/** One-shot warning for an address claim arriving from an untrusted peer. */
function warnUntrustedClaim(hop, kind) {
	if (warnedUntrustedClaim) return;
	warnedUntrustedClaim = true;
	console.warn(
		`[svelte-adapter-uws] Ignored the ${kind} client-address claim from an untrusted peer. ` +
		`The ${hop} is not in ${ENV_PREFIX}TRUSTED_PROXIES. ` +
		`If this hop is an authorized proxy, add its address or CIDR range to ${ENV_PREFIX}TRUSTED_PROXIES.`
	);
}

/**
 * Graceful-shutdown reconnect dispersal window in ms. When > 0, `shutdown()`
 * advises every connected client to reconnect on a jittered schedule in
 * `[0, RECONNECT_DISPERSAL_MS)` before closing it, so a draining node's clients
 * scatter instead of all reconnecting in one backoff window and stampeding the
 * replacement. Default 5000 (zero-config gets the good behavior); 0 restores the
 * exact legacy shutdown (no advisory frame).
 */
const _reconnect_dispersal_raw = parseInt(env('RECONNECT_DISPERSAL_MS', '5000'), 10);
export const reconnect_dispersal_ms = Number.isFinite(_reconnect_dispersal_raw) && _reconnect_dispersal_raw >= 0
	? _reconnect_dispersal_raw
	: 5000;

/**
 * Resolve the real client IP from a raw socket address, applying the
 * configured proxy header when present - gated on TRUSTED_PROXIES when that
 * is set. Returns the raw IP on any error so rate limiting and userData
 * injection always get a usable string. The optional third argument is the
 * direct socket peer (defaults to rawIp). Both it and the effective transport
 * peer must be trusted before accepting an HTTP header.
 * @type {(rawIp: string, headers: Record<string, string>, directIp?: string) => string}
 */
export const resolveClientIp = createClientIpResolver({
	addressHeader: address_header,
	xffDepth: xff_depth,
	matcher: trusted_proxies,
	onUntrusted: (_address, hop) => warnUntrustedClaim(hop, `${address_header} header`)
});

/**
 * Decode the transport-level addresses for a request/upgrade: the direct
 * socket peer, and the effective client address after the optional PROXY
 * protocol v2 substitution (opt-in via PROXY_PROTOCOL=1, gated on
 * TRUSTED_PROXIES when set). The ADDRESS_HEADER resolution then applies on
 * top of `effective` via resolveClientIp, which composes the two proxy
 * layers: an LB speaking PP2 in front of an app proxy appending XFF.
 * @param {{ getRemoteAddressAsText(): ArrayBuffer, getProxiedRemoteAddressAsText(): ArrayBuffer }} res
 * @returns {{ direct: string, effective: string }}
 */
export function resolveTransportAddress(res) {
	const direct = textDecoder.decode(res.getRemoteAddressAsText());
	if (!proxy_protocol) return { direct, effective: direct };
	if (trusted_proxies && !trusted_proxies.match(direct)) {
		// Only warn when a preamble was actually present - an untrusted peer
		// without one is just a normal direct client.
		const claimed = textDecoder.decode(res.getProxiedRemoteAddressAsText());
		if (claimed) warnUntrustedClaim('socket peer', 'PROXY-protocol');
		return { direct, effective: direct };
	}
	const proxied = textDecoder.decode(res.getProxiedRemoteAddressAsText());
	return { direct, effective: proxied || direct };
}

export const _t_app = monotonicNow();

export const app = is_tls
	? uWS.SSLApp(tlsOptions(ssl_cert, ssl_key, ssl_cipher_policy))
	: uWS.App();

// Fingerprint of the certificate the SSLApp default context is SERVING,
// captured in the same tick as the app creation above. The TLS hot-reload's
// change gate must baseline against this, not against a later read: module
// eval continues for seconds on a real app (static cache indexing, SSR init),
// and a renewal completing in that window would otherwise be recorded as
// already-served and silently gated off forever - the server would sit on the
// old cert until it expired. Null when unreadable (uWS read the file a moment
// earlier, so this is near-impossible); a null baseline makes the first reload
// event bypass the gate and converge on the disk cert, which is the safe
// direction.
export const boot_cert_fingerprint = (() => {
	if (!is_tls) return null;
	try {
		return new X509Certificate(readFileSync(ssl_cert)).fingerprint256;
	} catch {
		return null;
	}
})();

// WS_DEBUG=1 enables per-event logging for subscribe/publish/open/close.
// Read once at module load so it is never sampled inside a hot callback.
export const wsDebug = WS_ENABLED && env('WS_DEBUG', '') === '1';

// Per-connection traffic counters are only populated when the user has
// wired a `close` hook - the only place they surface. Sampled once at
// module load so the bump helpers below early-return at near-zero cost
// when no hook is registered.
export const closeHookRegistered = WS_ENABLED && !!wsModule.close;

/**
 * Whether the transport peer may supply configured forwarding headers
 * (`HOST_HEADER`, `PROTOCOL_HEADER`, `PORT_HEADER`). Always true when
 * `TRUSTED_PROXIES` is not configured.
 *
 * @param {string} directAddress - Direct socket peer address
 * @param {string} [effectiveAddress] - Effective transport address after any PROXY-protocol substitution
 * @returns {boolean}
 */
export function isTrustedProxyPeer(directAddress, effectiveAddress = directAddress) {
	return untrustedHop(trusted_proxies, effectiveAddress, directAddress) === null;
}

/** Where `get_origin` reads the origin from for a trusted proxy peer. Default scheme: 'https' for SSLApp. */
const ORIGIN_SOURCE = Object.freeze({
	isTls: is_tls,
	protocolHeader: protocol_header,
	hostHeader: host_header,
	portHeader: port_header
});

/** Where `get_origin` reads the origin from for an untrusted peer (ignores forwarding headers). */
const DIRECT_ORIGIN_SOURCE = Object.freeze({
	isTls: is_tls,
	protocolHeader: '',
	hostHeader: '',
	portHeader: ''
});

let warnedRefusedProxyHeader = false;

/**
 * Construct the origin from request headers. Throws an `OriginHeaderError`
 * for a value that cannot be part of one, and every lane that calls this
 * answers that 400.
 *
 * When `directPeerTrusted` is `false` (the direct peer did not match
 * `TRUSTED_PROXIES`), `PROTOCOL_HEADER` / `HOST_HEADER` / `PORT_HEADER` are
 * ignored and the origin is derived strictly from the `Host` header and the
 * listener's actual TLS state.
 *
 * @param {Record<string, string>} headers
 * @param {boolean} [directPeerTrusted=true]
 * @returns {string}
 */
export function get_origin(headers, directPeerTrusted = true) {
	const source = directPeerTrusted ? ORIGIN_SOURCE : DIRECT_ORIGIN_SOURCE;
	try {
		return originFromHeaders(headers, source);
	} catch (err) {
		// A refused CONFIGURED header is most often the proxy writing it
		// wrong, and then every request is answered 400 - say so once, with
		// the setting that names it. A refused Host header is only the client's.
		if (!warnedRefusedProxyHeader && err instanceof OriginHeaderError) {
			const setting = refusedHeaderSetting(err.header, source, ENV_PREFIX);
			if (setting !== null) {
				warnedRefusedProxyHeader = true;
				console.warn(`[svelte-adapter-uws] Answered a request 400 Bad Request: ${err.message} ` +
					`${setting} names it; if every request is refused, check what the proxy in front writes into it.`);
			}
		}
		throw err;
	}
}

// Whether a WebSocket permessage-deflate compressor is configured (any non-DISABLED
// `websocket.compression`). Used by the platform publish/send methods to resolve
// the per-message `compress` flag: when this is false (the default), every send
// stays uncompressed exactly as before. Per-message compression is only ever
// requested when a compressor actually exists, because passing `compress: true`
// on a connection with no compressor is not free (measured in
// bench/ws-compression-cpu.mjs).
export const WS_COMPRESSION_ON = Boolean(WS_OPTIONS && WS_OPTIONS.compression);

// The observer lanes (`checkSubscribe(..., { requireGrant: true })`) are fed
// client-named topics even though the check itself lives on the server-side
// Platform API. Keep their alphabet identical to the wire subscribe boundary.
// Exported from the shared config module so platform.js reads the same
// build-substituted WS_OPTIONS value as the wire handler.
export const ALLOW_NON_ASCII_TOPICS = Boolean(WS_OPTIONS && WS_OPTIONS.allowNonAsciiTopics);

// The reserved admin prefix, or `false` when the auto-mount is off. Derived
// here rather than at the route registration because the admin handler needs it
// too: it is what the handler checks the request's own pathname against, and
// two derivations of one prefix is one drift away from a check that passes for
// a route it does not describe.
export const ADMIN_PATH = (WS_OPTIONS && WS_OPTIONS.adminPath !== undefined) ? WS_OPTIONS.adminPath : '/__realtime';
