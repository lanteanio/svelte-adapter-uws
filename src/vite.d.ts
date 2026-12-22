import type { Plugin } from 'vite';
import type { WebSocketOptions } from './index.js';

/**
 * Subset of `WebSocketOptions` that the dev plugin honors. Picked from the
 * adapter's own type so the JSDoc and defaults of a listed flag stay in lockstep
 * with production.
 *
 * NOTE this is an explicit list, not an open door: a flag added to
 * `WebSocketOptions` does NOT appear here until it is named below. That gap is
 * how `authorizeWireSubscribe` came to be read by src/vite.js while being a type
 * error to pass, so a flag the dev server honors must be added in both places.
 * These options are flat. The plugin reads `handler`, `path`, `authPath` and
 * `authorizeWireSubscribe` from the adapter. Repeat the other security options
 * here to enforce the production posture, e.g. `uws({ allowedOrigins })`.
 */
type SharedAdapterOptions = Pick<
	WebSocketOptions,
	| 'path'
	| 'handler'
	| 'authPath'
	| 'allowedOrigins'
	| 'allowSystemTopicSubscribe'
	| 'allowNonAsciiTopics'
	| 'authPathRequireOrigin'
	| 'authorizeWireSubscribe'
	| 'maxPayloadLength'
	| 'messageAdmission'
	| 'egress'
>;

export interface UWSPluginOptions extends SharedAdapterOptions {
	/**
	 * Maximum inbound WebSocket message size in bytes. This is enforced by
	 * the dev `ws` receiver and reported by `platform.maxPayloadLength`.
	 * Must be a positive integer no greater than 2,147,483,647.
	 *
	 * @default 1048576 (1 MiB)
	 */
	maxPayloadLength?: number;

	/**
	 * Skip the development Origin check for WebSocket upgrades and the Vite
	 * Host allowlist for upgrades and authentication. With unpinned
	 * `allowedOrigins: 'same-origin'`, the Host policy allows localhost, its
	 * subdomains, IP literals, and hosts allowed by Vite, including under HTTPS.
	 * Set `server.allowedHosts` for a custom hostname or `ORIGIN` to pin the
	 * canonical origin. Authentication uses `authPathRequireOrigin` for its
	 * Origin check.
	 *
	 * @default false
	 */
	devSkipOriginCheck?: boolean;

	/**
	 * Timeout in milliseconds for `platform.request()` calls when running
	 * under the Vite dev plugin. Production has its own request-timeout
	 * path; this knob only applies in dev.
	 *
	 * @default 5000
	 */
	timeoutMs?: number;

	/**
	 * The built-in dev dashboard: a self-contained HTML page showing live
	 * connections, topics with subscriber counts, presence and cursor
	 * channels, pressure and egress readings, and versions - kept current
	 * over Server-Sent Events, with a downloadable static diagnostic report
	 * at `<path>/report`. Loopback-only: the socket, the `Host` header (over
	 * HTTP/2, `:authority`), and the `Origin` header (when present) must all
	 * name a loopback host, so
	 * neither a LAN peer under `--host` nor a DNS-rebound page can read it.
	 *
	 * `false` disables the dashboard; an object customizes the mount path.
	 *
	 * @default { path: '/__uws/dashboard' }
	 */
	dashboard?: boolean | { path?: string };
}

/**
 * Vite plugin for svelte-adapter-uws.
 *
 * Required when using WebSockets. Handles two things:
 * - Dev: spins up a WebSocket server so `event.platform` works during `npm run dev`
 * - Build: injects `hooks.ws` into Vite's SSR pipeline so application aliases, `$env`, and `$app` resolve correctly
 *
 * The plugin's dev options are separate from `adapter({ websocket: ... })`.
 * It reads the handler, the endpoint paths and `authorizeWireSubscribe` from
 * `adapter()`. Repeat other shared security flags explicitly.
 *
 * ```js
 * import { sveltekit } from '@sveltejs/kit/vite';
 * import adapter from 'svelte-adapter-uws';
 * import uws from 'svelte-adapter-uws/vite';
 *
 * export default {
 *   plugins: [
 *     sveltekit({ adapter: adapter({ websocket: { authorizeWireSubscribe: true } }) }),
 *     uws()
 *   ]
 * };
 * ```
 */
export default function uws(options?: UWSPluginOptions): Plugin;

/** @deprecated Use `uws()` instead. */
export { uws as uwsDev };

/** @deprecated Use `UWSPluginOptions` instead. */
export type UWSDevOptions = UWSPluginOptions;

declare global {
	/** Dev-mode platform object - set by the Vite plugin. Same API as production `event.platform`. */
	var __uws_dev_platform: import('./index.js').Platform | undefined;
}
