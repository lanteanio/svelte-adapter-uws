import type { ConnectOptions, ResolveUrlProvider, WSConnection } from './client.js';

/**
 * Use a static or per-attempt HTTPS endpoint implementing Protocol section 15.
 * URL providers return HTTPS URLs using the usual provider result shapes.
 */
export type WebTransportConnectOptions =
	| (Omit<Extract<ConnectOptions, { resolveUrl?: undefined }>, 'path'> & { url: string })
	| Omit<Extract<ConnectOptions, { resolveUrl: ResolveUrlProvider }>, 'path'>;

/**
 * Use the bundled client on one WebTransport reliable stream. Call before
 * creating client stores. Close any existing WebSocket connection first.
 * Reconnects use the selected carriage for every attempt.
 */
export function connectWebTransport(options: WebTransportConnectOptions): WSConnection;
