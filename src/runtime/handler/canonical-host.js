import { canonical_host_aliases, origin, host_header, port_header, protocol_header, is_tls, trusted_proxies, resolveTransportAddress, isTrustedProxyPeer } from './config.js';
import { collectRequestHeaders, isFramingHeader } from '../utils/request-headers.js';
import { originFromHeaders } from '../utils/origin.js';
import { invalidHost } from '../utils/request-target.js';
import { FORBIDDEN_METHODS, send400, send405, refuseRequest, sendFramingRefusal } from './http-helpers.js';

export const canonicalRedirectEnabled = canonical_host_aliases.length !== 0;
const aliases = new Set(canonical_host_aliases);
const source = { isTls: is_tls, hostHeader: host_header, portHeader: port_header, protocolHeader: protocol_header };
const directSource = { isTls: is_tls, hostHeader: '', portHeader: '', protocolHeader: '' };
const usesProxyHeaders = !!(host_header || port_header || protocol_header);

/**
 * Called only when opted in, after raw target validation and before either
 * static delivery or SSR deduplication. Mounted adapter probes never enter
 * this catch-all. Header collection preserves the existing duplicate rules;
 * unconfigured forwarding headers and forwarding headers from peers outside
 * `TRUSTED_PROXIES` cannot select an alias.
 * Nothing here reads a body: each answer to a request that still has one
 * coming is written once it has been read and discarded, within the drain
 * limit (see refuseRequest).
 * @param {import('uWebSockets.js').HttpResponse} res
 * @param {import('uWebSockets.js').HttpRequest} req
 * @param {string} pathname
 * @param {string} query
 * @param {string} method
 * @param {boolean} [directPeerTrusted]
 * @returns {boolean} whether a response was sent
 */
export function tryCanonicalHostRedirect(res, req, pathname, query, method, directPeerTrusted) {
	const headOnly = method === 'head';
	const headers = {};
	const ambiguous = collectRequestHeaders(req, headers);
	if (ambiguous !== null || !pathname.startsWith('/') || invalidHost(headers.host)) {
		if (isFramingHeader(ambiguous)) sendFramingRefusal(res, headOnly);
		else refuseRequest(res, req, (close) => send400(res, headOnly, close));
		return true;
	}
	let trusted = directPeerTrusted;
	if (trusted === undefined) {
		if (!trusted_proxies || !usesProxyHeaders) {
			trusted = true;
		} else {
			const addr = resolveTransportAddress(res);
			trusted = isTrustedProxyPeer(addr.direct, addr.effective);
		}
	}
	let authority;
	try {
		const fromHeaders = originFromHeaders(headers, trusted ? source : directSource);
		// Validate port range and IPv6 as well as the shared authority grammar.
		new URL(fromHeaders);
		authority = fromHeaders.slice(fromHeaders.indexOf('://') + 3).toLowerCase();
	} catch {
		refuseRequest(res, req, (close) => send400(res, headOnly, close));
		return true;
	}
	if (!aliases.has(authority)) return false;
	if (FORBIDDEN_METHODS.has(method)) {
		refuseRequest(res, req, (close) => send405(res, headOnly, close));
		return true;
	}
	const location = origin + pathname + (query ? '?' + query : '');
	refuseRequest(res, req, (close) => res.cork(() => {
		res.writeStatus('308 Permanent Redirect');
		res.writeHeader('location', location);
		res.endWithoutBody(0, close);
	}));
	return true;
}
