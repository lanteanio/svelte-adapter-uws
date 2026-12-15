import { trustTraceparent } from '../tracing-bridge.js';
import { extractTraceContext } from '../tracing.js';
import { trusted_proxies, isTrustedProxyPeer, resolveTransportAddress } from './config.js';

/**
 * Use the same transport decision as forwarded headers. Static assets
 * and early upgrade refusals have not needed the peer address yet.
 * @param {unknown} headers
 * @param {boolean | import('uWebSockets.js').HttpResponse} peer
 */
export function incomingTraceContext(headers, peer) {
	if (trustTraceparent === 'never') return null;
	if (trustTraceparent === 'proxy') {
		if (!trusted_proxies) return null;
		if (typeof peer !== 'boolean') {
			const { direct, effective } = resolveTransportAddress(peer);
			peer = isTrustedProxyPeer(direct, effective);
		}
		if (!peer) return null;
	}
	return extractTraceContext(headers);
}
