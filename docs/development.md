# Development, Preview & Production

[Package overview](../README.md) | [Public entry points](./entry-points.md)

## WebSocket development (requires the Vite plugin)

Use the Vite plugin for WebSocket support in development and to share modules in production (see [Step 2](./websocket.md#step-2-add-the-vite-plugin-required)). It spins up a `ws` WebSocket server alongside Vite's dev server, so the client protocol and `event.platform` API are available during development.

SvelteKit runs server hooks during prerendering and `vite preview` too. `event.platform` can be undefined there, so read it with `event.platform?.requestId` in hooks and prerendered routes. Where the plugin is loaded, preview gets a platform without connections: a publish runs and reaches nobody. In development, reading the platform without the plugin when WebSockets are configured raises a setup error. To exercise live connections, run `vite dev` with the plugin or the built server with `node build`.

It is a behavioural implementation of those contracts, not the production handler: it runs on `ws` and does not exercise the built uWS artifact, worker/cluster lifecycle, TLS, upgrade admission, or build-time option substitution. Security-sensitive runtime tests should also boot the built fixture; a passing dev-server test alone is not production evidence.

Messages that arrive together are handled in order, as in production, with one difference: when a client subscribes and closes in one write, the dev server can close before the subscription is recorded, and the `close` hook gets an empty `subscriptions` set.

Handler replacements serialize socket close, shutdown and initialization; see [Development lifecycle](./development-lifecycle.md) for resource ownership and timeout behavior.

Inbound message size does match production: both default to 1 MiB. The Vite plugin has a separate size limit. Repeat a custom production ceiling as `uws({ maxPayloadLength: 64 * 1024 })`; `platform.maxPayloadLength` reports the exact limit the dev server enforces.

When your `hooks.ws` file changes, the plugin reloads the handler and closes existing connections so they reconnect with the new code, avoiding a manual dev-server restart.

If `init` throws or rejects in development and cleanup succeeds, the next authentication POST or WebSocket upgrade after a one-second delay retries initialization. Repeated failures double the delay up to 30 seconds.

In development, unpinned `allowedOrigins: 'same-origin'` checks the host of WebSocket upgrades and authentication requests against Vite's configured host policy, including localhost, its subdomains, and IP literals. If a custom development hostname falls outside this policy, add it to `server.allowedHosts` even if the HTTPS page already loads, or set `ORIGIN` to pin the canonical origin.

`devSkipOriginCheck: true` skips the host policy on both routes and the origin check on WebSocket upgrades. Values other than `true`, `false` and `undefined` are refused. The authentication route keeps its origin check unless `authPathRequireOrigin` is `false` as well.

The dev server also serves a built-in, loopback-only diagnostics dashboard at `/__uws/dashboard` - live connections, topics, presence and versions over Server-Sent Events, with a downloadable static report for bug reports. See [docs/dev-dashboard.md](./dev-dashboard.md) for the access-control design, the `dashboard` plugin option, and the extension-section registry.

**vite.config.ts**

```ts
import adapter from "svelte-adapter-uws";
import { sveltekit } from "@sveltejs/kit/vite";
import uws from "svelte-adapter-uws/vite";

export default {
  plugins: [sveltekit({ adapter: adapter({ websocket: true }) }), uws()],
};
```

## `npm run preview` - WebSockets don't work

SvelteKit's preview server is Vite's built-in HTTP server. It doesn't know about uWebSockets.js or WebSocket upgrades. Your HTTP routes and SSR will work, but **WebSocket connections will fail**.

After building, run `ORIGIN=http://localhost:3000 node build` to test WebSockets locally.

## Production runtime (built uWS artifact)

For a local WebSocket server, pin the origin to the browser URL.

```bash
npm run build
ORIGIN=http://localhost:3000 node build
```

If you change the port, update the origin too.

```bash
PORT=8080 HOST=0.0.0.0 ORIGIN=http://localhost:8080 node build
```

Or with TLS:

```bash
SSL_CERT=./cert.pem SSL_KEY=./key.pem PORT=443 node build
```

### Stack traces

The source maps in `build/server` lead back to the files of your app. SvelteKit 3
writes them by default and applies them to an unexpected error before
`handleError` runs. For any other trace, for example from the WebSocket handler,
start the server with `node --enable-source-maps build`. SvelteKit 2 needs that
flag for every trace, and `build.sourcemap: true` in the Vite configuration.

These maps contain the source text of your server code, comments included. The
server never serves `build/server`; do not serve or publish the build folder with
other tools. Modules that SvelteKit generates appear without their text. On
SvelteKit 2, `build.sourcemap: true` also writes maps for the browser files, and
those are served.

## TypeScript setup

Add the platform type to your `src/app.d.ts`:

```ts
import type { Platform as AdapterPlatform } from "svelte-adapter-uws";

declare global {
  namespace App {
    interface Platform extends AdapterPlatform {}
  }
}

export {};
```

Now `event.platform.publish()`, `event.platform.topic()`, etc. are fully typed.
