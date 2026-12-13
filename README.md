# svelte-adapter-uws

Run SvelteKit HTTP and realtime workloads on uWebSockets.js with native TLS, built-in pub/sub, and a reactive Svelte client.

[Install the adapter](#installation) | [Serve your first HTTP route](#quick-start-http) | [Add realtime](#quick-start-websocket)

Use the [adapter reference](https://svelte-realtime.dev/docs/ecosystem/adapter)
for [configuration](https://svelte-realtime.dev/docs/ecosystem/adapter/config),
the [server platform](https://svelte-realtime.dev/docs/ecosystem/adapter/platform)
and the [client store](https://svelte-realtime.dev/docs/ecosystem/adapter/client).
For installation and project setup, follow the quick starts in the README
that ships with your adapter version.

HTTP and WebSockets share one process and port. For realtime, enable
`websocket` and add the Vite plugin. Before deploying, run the
[native preflight](#adding-the-adapter) and decide who can connect and
which topics each user can subscribe to.

**Upgrading?** Start at the stable [migration index](./MIGRATION.md), then use
the versioned [0.4.x to 0.5.x](./docs/migrations/0.4-to-0.5.md) or
[0.5.x to 0.6.x](./docs/migrations/0.5-to-0.6.md) guide. Multi-package
deployments should follow the ordered [ecosystem sequence](./docs/migrations/ecosystem-0.5-to-0.6.md).

## Version compatibility

The adapter runtime requires Node `>=22.0.0` and a matching native binary.
For a new project with `sv create` and SvelteKit 3, use Node 22.17 or later
on 22.x, or Node 24 or later on a [supported major](#adding-the-adapter).

Upgrade the three ecosystem packages together.

Use the same release line for the adapter, svelte-realtime and
svelte-adapter-uws-extensions. The 0.6 prereleases support SvelteKit 2 and 3
and wire revision 1. The published package lists its peer ranges and tested
Kit versions in [installTuple](./docs/releasing.md#install-tuples).

For the adapter alone, follow [installation](#adding-the-adapter).
If your app also uses extensions or realtime, install all the packages
you use in one command to resolve their peers together. Omit unused packages.

```bash
npm install --save-exact svelte-adapter-uws@next svelte-adapter-uws-extensions@next svelte-realtime@next
```

Follow the [application upgrade guide](./docs/migrations/ecosystem-0.5-to-0.6.md)
for native dependency cleanup, preflight and rollback.

The 0.6 adapter fetches uWebSockets.js **v20.72.0** from the upstream GitHub
release archive. It supports the 20.x API from v20.69.0 on platforms with a
matching Node binary. An application can select another compatible release as
a direct dependency or with a package manager override. To install on a network
that cannot reach GitHub, use [svelte-adapter-ws](https://www.npmjs.com/package/svelte-adapter-ws).

The stable 0.5.12 install uses a Git dependency and requires a Git client on PATH.

```bash
npm install svelte-adapter-uws@0.5.12 github:uNetworking/uWebSockets.js#v20.69.0
```

Choose compatible release lines for the adapter, realtime and extensions.
npm can reject a cross-series combination when the adapter falls outside a
declared peer range. Other package managers may only warn. Two prereleases
can satisfy those ranges without having been tested together. Check the
versions in the startup banner after upgrading.

Every production boot also prints the versions the process can actually see:
the adapter package metadata that produced the build, the wire revision parsed
from `protocol.schema.json`, and the resolved `svelte-realtime` /
`svelte-adapter-uws-extensions` versions - `not installed` means absent, `unresolvable` present but unreadable (fix the package; nothing is missing).
The same tuple is at `platform.introspect().versions`. When two deployments,
logs, or diagnostic reports disagree, compare this tuple first: a partial
upgrade or registry cooldown can leave allowed peer ranges resolving to
different concrete package versions.

## Installation

### Starting from scratch

Before running `sv create`, use Node 22.17 or later on 22.x, or Node 24 or
later. SvelteKit 3 requires the newer version even during installation.

```bash
npx sv create my-app
cd my-app
npm install
```

Current `sv create` projects keep SvelteKit options in `vite.config.ts`. After
installing the adapter below, edit that existing file using the consolidated
[HTTP example](#quick-start-http). Do not add a separate `svelte.config.js`.
SvelteKit 3 stops the build with `config_file_unsupported` if it finds one.
SvelteKit 2.62 and later in the 2.x line warn and ignore that file when
you pass options to `sveltekit(...)`.

The examples use the SvelteKit 3 scaffold's `#lib/*` imports. In `package.json`,
`"imports": { "#lib/*": "./src/lib/*" }` maps `#lib/server/auth.js` to
`src/lib/server/auth.js`. On SvelteKit 2, use `$lib/` instead or add
`alias: { "#lib": "src/lib" }` to the Kit options to keep the imports as written.

### Adding the adapter

For the 0.6 prerelease, run this in the application directory. If you also
use extensions or realtime, use the [combined install](#version-compatibility)
instead.

```bash
npm install svelte-adapter-uws@next
```

Keep the adapter in production dependencies. Installation runs no adapter
scripts. The adapter loads uWebSockets.js when SvelteKit calls `adapt()`,
and the generated server loads it again at startup on the deployment host.
Client-only projects and builds that select another adapter need no opt-out.

With pnpm 11 or 12, [pin the addon at the project root](docs/native-security.md#package-managers)
before installing. This keeps pnpm's default restrictions on transitive URL
dependencies. The adapter requires no build script approval.

> **Docker:** Use `node:22-trixie-slim` or another glibc >= 2.38 image. Bookworm-based images and Alpine won't work. See [Deploying with Docker](#deploying-with-docker).

The supported set is exactly what the pinned addon ships prebuilt binaries for - there is no source build to fall back on:

| platform | arch       | note                                              |
| -------- | ---------- | ------------------------------------------------- |
| linux    | x64, arm64 | glibc >= 2.38. musl (Alpine) has no binary at all |
| darwin   | x64, arm64 |                                                   |
| win32    | x64        | no arm64 binary is published                      |

The adapter runtime requires Node `>=22.0.0`. The pinned addon ships binaries for Node 22, 24 and 26. `engines` does not block a Node major outside that set, but there is no binary for one. A clone of this repository pins 22.23.4 in `.nvmrc` for local development, the Windows suite and specialized CI jobs. The Linux suite tracks the latest patches of Node 22, 24 and 26; setup-node logs each leg's exact release for reproducing failures.

If you plan to use WebSockets during development, also install `ws`:

```bash
npm install -D ws
```

The 0.6 prerelease includes a preflight command. Stable `0.5.12` does not.
Run it before building or deploying to check the running Node version, OS,
CPU, Linux libc and an actual load of the selected native addon. If a
prerequisite fails, the command exits non-zero and explains how to fix it.

```bash
npm exec -- svelte-adapter-uws-preflight
```

Continue only after the command prints `preflight OK`.

---

## Quick start: HTTP

SvelteKit 2 and 3 are supported. For HTTP, replace the adapter, build, and run the generated server.

**vite.config.ts**

```ts
import adapter from "svelte-adapter-uws";
import { sveltekit } from "@sveltejs/kit/vite";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [
    sveltekit({
      adapter: adapter(),
    }),
  ],
});
```

**Build and run:**

```bash
npm run build
node build
```

Your app is now running on `http://localhost:3000`.

#### Legacy two-file configuration

Projects on SvelteKit 2.61 and earlier normally call `sveltekit()` with no
argument and keep Kit options in `svelte.config.js`. For an existing project
with that shape, retain the two files and replace its adapter there:

```js run
// svelte.config.js - legacy projects only
import adapter from "svelte-adapter-uws";

export default {
  kit: {
    adapter: adapter(),
  },
};
```

If your project already passes options to `sveltekit(...)`, replace the
adapter in `vite.config.ts`. On SvelteKit 2.62 and later in the 2.x line,
editing the ignored `svelte.config.js` can leave adapter-auto active and
produce no runnable `build/index.js`. SvelteKit 3 rejects the separate file.

To change the host or port:

```bash
HOST=0.0.0.0 PORT=8080 node build
```

---

## Quick start: HTTPS

Native HTTPS requires both `SSL_CERT` and `SSL_KEY`; with them set,
uWebSockets.js terminates TLS directly and a reverse proxy is optional.

The default `SSL_CIPHER_POLICY=aead` requires forward-secret TLS 1.2 AEAD suites. The native prebuilt rejects TLS 1.2 client-initiated renegotiation and honors the client's order among eligible suites.
See [native security policies](./docs/native-security.md) for compatibility mode,
route body budgets and delivery authorization. Use the HTTP configuration above.

**Build and run with TLS:**

```bash
npm run build
SSL_CERT=/path/to/cert.pem SSL_KEY=/path/to/key.pem node build
```

Your app is now running on `https://localhost:3000`.

> Set both `SSL_CERT` and `SSL_KEY`. Startup checks that the files are readable
> and contain a PEM certificate and its matching unencrypted PEM private key.
> If a check fails, the diagnostic names the setting and path.

### Behind a reverse proxy (nginx, Caddy, etc.)

If your proxy terminates TLS and forwards to HTTP:

```bash
ORIGIN=https://example.com node build
```

Or if you want flexible header-based detection:

```bash
PROTOCOL_HEADER=x-forwarded-proto HOST_HEADER=x-forwarded-host node build
```

> **Important:** `PROTOCOL_HEADER`, `HOST_HEADER`, `PORT_HEADER`, and `ADDRESS_HEADER` are trusted verbatim by default, and only from a listed peer once `TRUSTED_PROXIES` is set. Only set these when running behind a reverse proxy that overwrites the corresponding headers on every request. If the server is directly internet-facing, clients can spoof these values. When in doubt, use a fixed `ORIGIN` instead.

A proxy that appends its line instead of overwriting is handled rather than being an error. When a request arrives with two `X-Forwarded-Proto` lines the last one wins, because that is the line the hop in front wrote and an earlier one is whatever the client sent. The same rule covers `HOST_HEADER`, `PORT_HEADER` and every `ADDRESS_HEADER` name except `x-forwarded-for`, which keeps all of its lines joined with `", "` so `XFF_DEPTH` can count the hops. Without `ORIGIN`, the URL your app, your `admin()` handler and your `authenticate` hook see is built from the `Host` header, or from the `HOST_HEADER`, `PORT_HEADER` and `PROTOCOL_HEADER` values that stand in for it. Each must be what it names: a host name, IPv4 address or bracketed IPv6 address with an optional port, a port number, and `http` or `https`. Leading zeros in `PORT_HEADER` are ignored when building and comparing origins. Invalid values are answered `400 Bad Request` before your code runs - `Host: a/admin?` would otherwise put its own path in front of the one in the request line. A refused configured header prints one warning naming it, because a proxy that writes it wrong turns every request into a 400. Built assets and health probes normally build no URL. Opt in to canonical site redirects with `ORIGIN=https://example.com CANONICAL_HOST_ALIASES=www.example.com`: listed aliases receive a method-preserving 308 before static, prerendered and SSR handling, retaining the raw path and query. The allowlist reads `Host`, or the configured `HOST_HEADER` with `PORT_HEADER` and the existing last-line proxy policy; unconfigured forwarding headers have no effect. Unlisted hosts, including loopback and container names, keep serving normally. Mounted liveness/readiness probes and other adapter endpoints remain outside this site redirect.

To make the trust mechanical instead of topological, set `TRUSTED_PROXIES` to a comma-separated list of proxy addresses or CIDR ranges (IPv4 and IPv6):

```bash
ADDRESS_HEADER=x-forwarded-for TRUSTED_PROXIES=10.0.0.0/8,::1 node build
```

With `TRUSTED_PROXIES` set, the direct socket peer must be listed before the adapter uses `ADDRESS_HEADER`, `HOST_HEADER`, `PROTOCOL_HEADER` or `PORT_HEADER`; behind an unlisted peer it builds the request URL from `Host` and the listener's own TLS state. For `X-Forwarded-For`, each entry strips any trailing `:port` on IPv4 or brackets and optional `:port` on IPv6 (non-address tokens such as `unknown` stay trimmed and count as unlisted), and the resolver walks from the right up to `XFF_DEPTH` and returns the first unlisted hop it meets, even when the chain is shorter than `XFF_DEPTH`. List each forwarding proxy between the listener and that position. Both SSR `getClientAddress()` and the rate limiter fall back to the effective transport address only when every entry in a short chain is listed, or when the allowlist is unset and the chain is shorter than `XFF_DEPTH`. SSR reports a configuration error when a trusted writer omits the configured header. A nonempty allowlist containing only commas or whitespace stops startup. SSR, `authenticate`, `upgrade` and `userData` report [one spelling per client address](docs/native-security.md#one-spelling-per-client-address).

If your load balancer speaks [PROXY protocol v2](https://www.haproxy.org/download/1.8/doc/proxy-protocol.txt) (HAProxy, AWS NLB, etc.), opt in with `PROXY_PROTOCOL=1`. A listed balancer can supply the effective transport address. To honor `ADDRESS_HEADER`, `HOST_HEADER`, `PROTOCOL_HEADER` or `PORT_HEADER` as well, include the proxy that wrote the header in `TRUSTED_PROXIES`. Its address appears as the PROXY-protocol source. If that source is unlisted, it remains the client address and the adapter logs one warning naming the refused hop. Without an allowlist any peer that can reach the listener may supply a PROXY-protocol source.

**Repeated header lines.** A request carrying two lines of the same header is not resolved by last-wins across the board; the policy is fixed per header class. A repeated `host`, `content-length`, `transfer-encoding`, `content-type`, `authorization`, `proxy-authorization` or `origin` is answered `400 Bad Request`, and a WebSocket upgrade carrying one is refused with the same status: those headers decide how a request is framed, how its body is parsed, who it is from, or which origin it claims, and the value this layer picked might not be the one the proxy in front picked. Every other repeated header is merged or picked. `cookie` joins with `"; "` (what an HTTP/2 to HTTP/1.1 downgrade at an edge proxy produces). `set-cookie` keeps its first line and is never joined - a comma is legal inside an `Expires` date. The single-valued proxy headers keep their last line: the names you configured through `PROTOCOL_HEADER` / `HOST_HEADER` / `PORT_HEADER` / `ADDRESS_HEADER` (`x-forwarded-for` excepted - it stays joined, which is what `XFF_DEPTH` counts), plus the ubiquitous spellings (`x-forwarded-proto`, `x-forwarded-host`, `x-forwarded-port`, `x-real-ip`, `cf-connecting-ip`, `true-client-ip`, and friends) whether or not you configured them. Everything else is comma-joined in arrival order, including vendor chains such as `x-original-forwarded-for`, `forwarded` and `via` - with one carve-out: naming one of those as your `ADDRESS_HEADER` moves it into the last-line class, because the client-IP resolver reads any name other than `x-forwarded-for` as a single address and a joined value would put the client's own bytes in front of the proxy's. Fetch-only family transports follow the [header provenance exception](docs/transport-availability.md#identity-header-line-provenance) when raw line counts are unavailable.

---

## Quick start: WebSocket

Four things to do:

1. **Enable WebSocket in the adapter**
2. **Add the Vite plugin** (for dev mode)
3. **Use the client store** in your Svelte components
4. **Publish from the server**

### Step 1: Enable WebSocket

**vite.config.ts** - Steps 1 and 2 use this one current `sv` file:

```ts
import adapter from "svelte-adapter-uws";
import { sveltekit } from "@sveltejs/kit/vite";
import { defineConfig } from "vite";
import uws from "svelte-adapter-uws/vite";

export default defineConfig({
  plugins: [
    sveltekit({
      adapter: adapter({
        websocket: true,
      }),
    }),
    uws(),
  ],
});
```

This configures the production pub/sub endpoint at `/ws`. The built server
needs a host pin for its default same-origin check. Set it when you
[run the server](#step-4-publish-from-the-server). The endpoint provides no
authentication or application topic authorization by default. Add the policy
described under [Authentication](#authentication) before exposing protected topics.

### Step 2: Add the Vite plugin (required)

The `uws()` entry in the preceding `vite.config.ts` is **required** when using
WebSockets. It does two things:

1. **Dev mode** - spins up a WebSocket server so `event.platform` works during `npm run dev`
2. **Production builds** - runs your `hooks.ws` file through Vite's pipeline so application aliases, `$env`, and `$app` imports resolve correctly

Without it, `event.platform` won't work in dev. On SvelteKit 3, server modules that import `$app` or `$env` require `uws()`; the standalone build fallback refuses those imports with a configuration hint.

The plugin reads `websocket.handler`, `websocket.path` and `websocket.authPath`
from the adapter. Repeat security and traffic limits directly on `uws()`
to exercise them in dev. See the [Vite plugin options table](./docs/adapter-options.md#vite-plugin-options)
for each setting and its production equivalent.

For a legacy two-file project, keep the adapter options in
`svelte.config.js` and add `uws()` beside the existing no-argument
`sveltekit()` call in `vite.config.js`. Do not copy that legacy split into a
current `sv` project.

### Step 3: Use the client store

**src/routes/+page.svelte**

```svelte
<script>
  import { on, status } from 'svelte-adapter-uws/client';

  // Subscribe to the 'notifications' topic
  // Auto-connects, auto-subscribes, auto-reconnects
  const notifications = on('notifications');
</script>

{#if $status === 'open'}
  <span>Connected</span>
{/if}

{#if $notifications}
  <p>Event: {$notifications.event}</p>
  <p>Data: {JSON.stringify($notifications.data)}</p>
{/if}
```

### Step 4: Publish from the server

**src/routes/api/notify/+server.js**

```js run
export async function POST({ request, platform }) {
  const data = await request.json();

  // This sends to ALL clients subscribed to 'notifications'
  platform.publish("notifications", "new-message", data);

  return new Response("OK");
}
```

**Build and run**

For a local check, pin the origin to the address you open in the browser.
The WebSocket endpoint needs a trusted host for its same-origin check.

```bash
npm run build
ORIGIN=http://localhost:3000 node build
```

Open `http://localhost:3000`. Behind a TLS proxy, set `ORIGIN` to the public
HTTPS origin. With native TLS, supply both `SSL_CERT` and `SSL_KEY`. You can
also authenticate the connection in an [`upgrade()` hook](#authentication).

---

## Quick start: WSS (TLS-encrypted WebSocket)

WSS encrypts the WebSocket transport; it does not authenticate a client,
authorize a topic, validate application messages, or preserve TLS past a
terminating proxy. First complete all four WebSocket quick-start steps above.
For native WSS, set both `SSL_CERT` and `SSL_KEY`; the upgrade then uses the
same TLS listener as HTTPS. Configure [authentication](#authentication) and
application authorization separately.

**vite.config.ts**

```ts
import adapter from "svelte-adapter-uws";
import { sveltekit } from "@sveltejs/kit/vite";
import { defineConfig } from "vite";
import uws from "svelte-adapter-uws/vite";

export default defineConfig({
  plugins: [
    sveltekit({
      adapter: adapter({
        websocket: true,
      }),
    }),
    uws(),
  ],
});
```

On SvelteKit 2.61 and earlier, put the same `adapter({ websocket: true })` call
under `kit.adapter` in `svelte.config.js` and keep `uws()` after `sveltekit()`
in the Vite config. With the setup above, SvelteKit 3 rejects a separate
`svelte.config.js` and SvelteKit 2.62 or later in the 2.x line ignores it.

```bash
npm run build
SSL_CERT=/path/to/cert.pem SSL_KEY=/path/to/key.pem node build
```

When the page is served over HTTPS, the client store selects `wss://`. That
scheme selection happens only after the server/proxy TLS prerequisite above and
does not configure authentication or authorization.

---

## Development, Preview & Production

### WebSocket development (requires the Vite plugin)

The Vite plugin is required for WebSocket support in both dev and production (see [Step 2](#step-2-add-the-vite-plugin-required)). It spins up a `ws` WebSocket server alongside Vite's dev server, so the client protocol and `event.platform` API are available during development. It is a behavioural implementation of those contracts, not the production handler: it runs on `ws` and does not exercise the built uWS artifact, worker/cluster lifecycle, TLS, upgrade admission, or build-time option substitution. Security-sensitive runtime tests should also boot the built fixture; a passing dev-server test alone is not production evidence. Handler replacements serialize socket close, shutdown and initialization; see [Development lifecycle](./docs/development-lifecycle.md) for resource ownership and timeout behavior.

Inbound message size does match production: both default to 1 MiB. The Vite plugin has a separate size limit. Repeat a custom production ceiling as `uws({ maxPayloadLength: 64 * 1024 })`; `platform.maxPayloadLength` reports the exact limit the dev server enforces.

When your `hooks.ws` file changes, the plugin reloads the handler and closes existing connections so they reconnect with the new code, avoiding a manual dev-server restart.

If `init` throws or rejects in development and cleanup succeeds, the next authentication POST or WebSocket upgrade after a one-second delay retries initialization. Repeated failures double the delay up to 30 seconds.

In development, unpinned `allowedOrigins: 'same-origin'` checks the host of WebSocket upgrades and authentication requests against Vite's configured host policy, including localhost, its subdomains, and IP literals. If a custom development hostname falls outside this policy, add it to `server.allowedHosts` even if the HTTPS page already loads, or set `ORIGIN` to pin the canonical origin. `devSkipOriginCheck: true` skips the host policy on both routes and the origin check on WebSocket upgrades. The authentication route uses `authPathRequireOrigin` for its origin check.

The dev server also serves a built-in, loopback-only diagnostics dashboard at `/__uws/dashboard` - live connections, topics, presence, pressure, and versions over Server-Sent Events, with a downloadable static report for bug reports. See [docs/dev-dashboard.md](docs/dev-dashboard.md) for the access-control design, the `dashboard` plugin option, and the extension-section registry.

**vite.config.ts**

```ts
import adapter from "svelte-adapter-uws";
import { sveltekit } from "@sveltejs/kit/vite";
import uws from "svelte-adapter-uws/vite";

export default {
  plugins: [sveltekit({ adapter: adapter({ websocket: true }) }), uws()],
};
```

### `npm run preview` - WebSockets don't work

SvelteKit's preview server is Vite's built-in HTTP server. It doesn't know about uWebSockets.js or WebSocket upgrades. Your HTTP routes and SSR will work, but **WebSocket connections will fail**.

After building, run `ORIGIN=http://localhost:3000 node build` to test WebSockets locally.

### Production runtime (built uWS artifact)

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

---

## Where to go next

- Use the [adapter reference](https://svelte-realtime.dev/docs/ecosystem/adapter)
  to look up options and APIs. Start with the [interactive tutorial](https://svelte-realtime.dev/tutorial)
  for a walkthrough of the ecosystem.
- Check [deployment](https://svelte-realtime.dev/docs/ecosystem/adapter/deployment)
  before going live. For a running service, see
  [troubleshooting](https://svelte-realtime.dev/docs/ecosystem/adapter/troubleshooting)
  and the [operations pack](./docs/operations/v1/README.md).
- See the [ecosystem architecture](https://svelte-realtime.dev/docs/architecture)
  for how the packages work together. Use the [public entry points](#public-entry-points)
  to find the import path and support status for this release.

**Files shipped with this version**

[migration guide](./MIGRATION.md) | [wire protocol](./PROTOCOL.md) |
[observability contract](./docs/observability.md) |
[privacy integration contract](./docs/privacy-integration.md) |
[capacity kit v1](./docs/capacity/v1/README.md) |
[translation contract](./docs/translating.md) |
[compatibility manifest](./docs/compatibility.v2.csv) |
[protocol conformance](./docs/protocol-conformance.md) |
[protocol schema](./protocol.schema.json) | [test vectors](./test-vectors/README.md) |
[release history](./CHANGELOG.md)

**Official links:** [GitHub owner](https://github.com/lanteanio) | [Documentation](https://svelte-realtime.dev/) | [Live demo](https://svelte-realtime-demo.lantean.io/) | `svti.me` is the ecosystem-owned runtime-help redirect domain.

[Contributing](./CONTRIBUTING.md) - clone-to-green, source map, change recipes, and required verification.
[Architecture](./docs/architecture.md) - ecosystem boundaries, deployment topologies, failure ownership, memory pressure, and release coupling.

## What you get

- **HTTP & HTTPS** - native TLS via uWebSockets.js `SSLApp` when both `SSL_CERT` and `SSL_KEY` are set; a reverse proxy is optional
- **WebSocket & WSS transport** - built-in pub/sub with a reactive Svelte client store; WSS encrypts transport but does not authenticate clients or authorize topics
- **In-memory static file cache** - assets loaded once at startup, served from RAM with precompressed brotli/gzip variants. Immutable assets without validators return the full representation (200) even for a range request.
- **Dynamic response compression** - SSR HTML and API JSON bodies up to 1 MiB compressed on the fly with brotli or gzip, with a strong `ETag` sent weak. Responses carrying `Set-Cookie` or `Cache-Control: no-transform` skip dynamic compression.
- **Backpressure handling** - bounded streaming and configurable per-connection send-buffer controls
- **Graceful shutdown** - waits for in-flight requests before exiting
- **Liveness + readiness probes** - `/healthz` (always 200 while up) and `/readyz` (503 `starting` before `init` commits, 503 `draining` once shutdown begins) out of the box, answering GET and HEAD
- **WebSocket setup** - enable `websocket`, add the required Vite plugin, and choose the authentication and topic-authorization policy your app needs

## Table of contents

**Getting started**

- [Public entry points](#public-entry-points)
- [Version compatibility](#version-compatibility)
- [Installation](#installation)
- [Quick start: HTTP](#quick-start-http)
- [Quick start: HTTPS](#quick-start-https)
- [Quick start: WebSocket](#quick-start-websocket)
- [Quick start: WSS (TLS-encrypted WebSocket)](#quick-start-wss-tls-encrypted-websocket)
- [Development, Preview & Production](#development-preview--production)

**Configuration**

- [Adapter options](#adapter-options)
- [Verifying a received webhook](#verifying-a-received-webhook-svelte-adapter-uwspluginswebhooks)
- [Sending a webhook](#sending-a-webhook-deliverwebhook-and-the-delivery-controls)
- [Environment variables](#environment-variables)
- [TypeScript setup](#typescript-setup)
- [Svelte 4 support](#svelte-4-support)

**WebSocket deep dive**

- [WebSocket handler (`hooks.ws`)](#websocket-handler-hooksws)
- [Authentication](#authentication)
- [Custom 101 response headers](#custom-101-response-headers-svelte-adapter-uwsupgrade-response)
- [Refreshing session cookies on WebSocket connect](#refreshing-session-cookies-on-websocket-connect)
- [Platform API (`event.platform`)](#platform-api-eventplatform)
- [Client store API](#client-store-api)
- [Seeding initial state](#seeding-initial-state)

**[Plugins](#plugins)**

- [Authorization model](#authorization-model)
- [Middleware](#middleware)
- [Replay (SSR gap)](#replay-ssr-gap)
- [Dedup (idempotency window)](#dedup-idempotency-window)
- [Presence](#presence)
- [Typed channels](#typed-channels)
- [Throttle/debounce](#throttledebounce)
- [Rate limiting](#rate-limiting)
- [Cursor (ephemeral state)](#cursor-ephemeral-state)
- [Smooth (prediction and reconciliation)](#smooth-prediction-and-reconciliation)
- [CRDT documents](#crdt-documents-replicas-sync-persistence)
- [Queue (ordered delivery)](#queue-ordered-delivery)
- [Lock (per-key serialization)](#lock-per-key-serialization)
- [Session (in-process store with sliding TTL)](#session-in-process-store-with-sliding-ttl)
- [Broadcast groups](#broadcast-groups)

**Deployment & scaling**

- [Deploying with Docker](#deploying-with-docker)
- [Clustering](#clustering)
- [OS tuning for production](#os-tuning-for-production)
- [Performance](#performance)

**Examples**

- [Full example: real-time todo list](#full-example-real-time-todo-list)

**Help**

- [Troubleshooting](#troubleshooting)
- [Testing](#testing)
- [Test harness for WebSocket handlers](#test-harness-for-websocket-handlers)
- [Deterministic simulation](#deterministic-simulation)
- [Resource-leak harness](#resource-leak-harness)
- [Why this project exists](#why-this-project-exists)
- [Related projects](#related-projects)
- [License](#license)

## Public entry points

<details>
<summary>Import paths, environments and support status</summary>

| Entry point | Role | Environment | Stability | Guide | Deprecation |
|---|---|---|---|---|---|
| `svelte-adapter-uws` | SvelteKit adapter and build output | Node build | supported | [Quick start](#quick-start-http) | none |
| `svelte-adapter-uws/upgrade-response` | WebSocket 101 response headers | Node runtime | supported | [Custom 101 headers](#custom-101-response-headers-svelte-adapter-uwsupgrade-response) | none |
| `svelte-adapter-uws/connection` | Connection identity and the close contract | Node runtime | supported | [Session resume](#session-resume) | none |
| `svelte-adapter-uws/subscriptions` | Accounted topic membership for plugins | Node runtime | supported | [Plugins](#plugins) | none |
| `svelte-adapter-uws/egress` | Publish-egress ledger and option validation for external buses | Node runtime | supported | [External bus egress](./docs/tenancy.md#external-bus-egress-configuration) | none |
| `svelte-adapter-uws/internal/native` | Native transport for generated servers | Node runtime | supported | [Native transport security](./docs/native-security.md) | none |
| `svelte-adapter-uws/platform-contract` | Explicit platform capability contracts and member inventory | Universal | supported | [Platform contract](./docs/platform-contract.md) | none |
| `svelte-adapter-uws/client` | Reactive connection and topic stores | Browser | supported | [Client store API](#client-store-api) | none |
| `svelte-adapter-uws/client/core` | Connection for sends and server requests | Browser | supported | [RPC-only clients](#rpc-only-clients) | none |
| `svelte-adapter-uws/client/webtransport` | Opt-in reliable stream for the bundled client | Browser | experimental | [WebTransport client](./docs/client-webtransport.md) | none |
| `svelte-adapter-uws/vite` | Development WebSocket and handler build plugin | Node build/dev | supported | [Development parity](#development-preview--production) | none |
| `svelte-adapter-uws/testing` | In-process handler integration harness | Node test | supported | [Test harness](#test-harness-for-websocket-handlers) | none |
| `svelte-adapter-uws/sim` | Deterministic network and cluster simulator | Node test | experimental | [Simulation](#deterministic-simulation) | none |
| `svelte-adapter-uws/safe-url` | Outbound SSRF policy and address classification | Node runtime | supported | [Outbound SSRF gate](#outbound-ssrf-gate-svelte-adapter-uwssafe-url) | none |
| `svelte-adapter-uws/observability` | Signal manifest, diagnostic formatter/parser, and schema validator | Universal | supported | [Package-attributed diagnostics](#package-attributed-diagnostics) | none |
| `svelte-adapter-uws/plugins/replay` | Server replay buffer | Node runtime | supported | [Replay](#replay-ssr-gap) | none |
| `svelte-adapter-uws/plugins/replay/client` | Browser replay client | Browser | supported | [Replay](#replay-ssr-gap) | none |
| `svelte-adapter-uws/plugins/revocation` | Local identity revocation | Node runtime | supported | [Identity revocation](./docs/plugins.md#identity-revocation) | none |
| `svelte-adapter-uws/plugins/presence` | Server presence registry | Node runtime | supported | [Presence](#presence) | none |
| `svelte-adapter-uws/plugins/presence/client` | Reactive presence client | Browser | supported | [Presence](#presence) | none |
| `svelte-adapter-uws/plugins/channels` | Typed server topics | Node runtime | supported | [Typed channels](#typed-channels) | none |
| `svelte-adapter-uws/plugins/channels/client` | Typed client topics | Browser | supported | [Typed channels](#typed-channels) | none |
| `svelte-adapter-uws/plugins/throttle` | Topic throttle and debounce | Node runtime | supported | [Throttle and debounce](#throttledebounce) | none |
| `svelte-adapter-uws/plugins/ratelimit` | Message rate limiting | Node runtime | supported | [Rate limiting](#rate-limiting) | none |
| `svelte-adapter-uws/plugins/cursor` | Server cursor fan-out | Node runtime | supported | [Cursor](#cursor-ephemeral-state) | none |
| `svelte-adapter-uws/plugins/cursor/client` | Reactive cursor client | Browser/worker | supported | [Cursor](#cursor-ephemeral-state) | none |
| `svelte-adapter-uws/plugins/cursor/store` | Cursor store and moves for DOM rendering | Browser | supported | [Cursor](#cursor-ephemeral-state) | none |
| `svelte-adapter-uws/plugins/middleware` | Message middleware pipeline | Node runtime | supported | [Middleware](#middleware) | none |
| `svelte-adapter-uws/plugins/queue` | Per-key ordered work queue | Node runtime | supported | [Queue](#queue-ordered-delivery) | none |
| `svelte-adapter-uws/plugins/groups` | Server broadcast groups | Node runtime | supported | [Broadcast groups](#broadcast-groups) | none |
| `svelte-adapter-uws/plugins/groups/client` | Reactive group client | Browser | supported | [Broadcast groups](#broadcast-groups) | none |
| `svelte-adapter-uws/plugins/lock` | Per-key critical sections | Node runtime | supported | [Lock](#lock-per-key-serialization) | none |
| `svelte-adapter-uws/plugins/session` | In-process session store | Node runtime | supported | [Session](#session-in-process-store-with-sliding-ttl) | none |
| `svelte-adapter-uws/plugins/dedup` | Idempotency window | Node runtime | supported | [Dedup](#dedup-idempotency-window) | none |
| `svelte-adapter-uws/plugins/crdt` | CRDT wire codec and authority | Node runtime | supported | [CRDT documents](#crdt-documents-replicas-sync-persistence) | none |
| `svelte-adapter-uws/plugins/crdt/client` | Binary CRDT client sink | Browser | supported | [CRDT client sink](#crdt-binary-client-sink) | none |
| `svelte-adapter-uws/plugins/crdt/replica` | Local CRDT replica primitives | Browser/Node | supported | [CRDT documents](#crdt-documents-replicas-sync-persistence) | none |
| `svelte-adapter-uws/plugins/crdt/channel` | Reactive CRDT channel | Browser | supported | [CRDT documents](#crdt-documents-replicas-sync-persistence) | none |
| `svelte-adapter-uws/plugins/smooth` | Server prediction authority and codec | Node runtime | supported | [Smooth](#smooth-prediction-and-reconciliation) | none |
| `svelte-adapter-uws/plugins/smooth/client` | Prediction and interpolation client | Browser | supported | [Smooth](#smooth-prediction-and-reconciliation) | none |
| `svelte-adapter-uws/plugins/smooth/random` | Shared deterministic random stream | Browser/Node | supported | [Shared random](#deterministic-shared-random) | none |
| `svelte-adapter-uws/plugins/webhooks` | SSRF-gated webhook delivery | Node runtime | supported | [Webhooks](#verifying-a-received-webhook-svelte-adapter-uwspluginswebhooks) | none |
| `svelte-adapter-uws/package.json` | Package manifest and installable ecosystem tuple | Universal | supported | [Install tuples](./docs/releasing.md#install-tuples) | none |

</details>

**Configuration**

## Adapter options

Configure builds, HTTP handling, and WebSockets with the [configuration guide](https://svelte-realtime.dev/docs/ecosystem/adapter/config). See the [option notes for this release](./docs/adapter-options.md) for defaults and examples.

### WebSocket options

See [WebSocket options](./docs/adapter-options.md#websocket-options).

### Backpressure and connection limits

See [Backpressure and connection limits](./docs/adapter-options.md#backpressure-and-connection-limits).

#### Package-attributed diagnostics

`svelte-adapter-uws/observability`: see [Package-attributed diagnostics](./docs/adapter-options.md#package-attributed-diagnostics).

#### Cluster-wide metrics

See [Cluster-wide metrics](./docs/adapter-options.md#cluster-wide-metrics).

#### Shipped queries, alerts and a runbook

See [Shipped queries, alerts and a runbook](./docs/adapter-options.md#shipped-queries-alerts-and-a-runbook).

#### Layered admission: upgrade-path + message-path

See [Layered admission: upgrade-path + message-path](./docs/adapter-options.md#layered-admission-upgrade-path--message-path).

#### Publish-egress budget (`websocket.egress`)

See [Publish-egress budget (`websocket.egress`)](./docs/adapter-options.md#publish-egress-budget-websocketegress).

### Security configuration

See [Security configuration](./docs/adapter-options.md#security-configuration).

### Outbound SSRF gate (`svelte-adapter-uws/safe-url`)

`svelte-adapter-uws/safe-url`: see [Outbound SSRF gate (`svelte-adapter-uws/safe-url`)](./docs/adapter-options.md#outbound-ssrf-gate-svelte-adapter-uwssafe-url).

### Verifying a received webhook (`svelte-adapter-uws/plugins/webhooks`)

`svelte-adapter-uws/plugins/webhooks`: see [Verifying a received webhook (`svelte-adapter-uws/plugins/webhooks`)](./docs/adapter-options.md#verifying-a-received-webhook-svelte-adapter-uwspluginswebhooks).

### Sending a webhook (`deliverWebhook` and the delivery controls)

See [Sending a webhook (`deliverWebhook` and the delivery controls)](./docs/adapter-options.md#sending-a-webhook-deliverwebhook-and-the-delivery-controls).

### Capacity model

See [Capacity model](./docs/adapter-options.md#capacity-model). Plan peak load with the [capacity worksheet and launch gate](./docs/capacity/v1/README.md).

### Static file behavior

See [Static file behavior](./docs/adapter-options.md#static-file-behavior).

#### Cache policy for versioned custom assets (`staticCacheControl`)

See [Cache policy for versioned custom assets (`staticCacheControl`)](./docs/adapter-options.md#cache-policy-for-versioned-custom-assets-staticcachecontrol).

#### Security headers on static assets (`staticHeaders`)

See [Security headers on static assets (`staticHeaders`)](./docs/adapter-options.md#security-headers-on-static-assets-staticheaders).

#### Dotfiles are not served (`staticDotfiles`)

See [Dotfiles are not served (`staticDotfiles`)](./docs/adapter-options.md#dotfiles-are-not-served-staticdotfiles).

## Environment variables

All variables are set at **runtime** (when you run `node build`), not at build time.
`envPrefix` must be a string (default `''`). If you set `envPrefix: 'MY_APP_'` in the adapter config, all variables are prefixed (e.g. `MY_APP_PORT` instead of `PORT`). The Vite plugin reads the same prefix from that adapter config: set `MY_APP_ORIGIN` to pin the dev authentication request URL and same-origin checks; bare `ORIGIN` is ignored when a prefix is configured. The built server refuses to start if a variable uses that prefix with a name outside the table below.

Set `PROXY_PROTOCOL`, `WS_DEBUG`, `RESTART_ON_STATE_DIVERGENCE` and `SSL_WATCH` to exactly `0` or `1`, or leave them unset for their defaults. `RECONNECT_DISPERSAL_MS` accepts whole milliseconds written in decimal digits from `0` through `9007199254740991`. Blank or invalid values stop startup even when the feature is inactive. The cluster primary checks these settings again after `primaryInit` and before starting workers.

| Variable                      | Default      | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ----------------------------- | ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `HOST`                        | `0.0.0.0`    | Bind address. `::` listens on IPv6 and, on most systems, IPv4 as well; an IPv4 client is still reported as its IPv4 address, and IPv4 entries in `TRUSTED_PROXIES` match it                                                                                                                                                                                                                                                                                                     |
| `PORT`                        | `3000`       | Listen port                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `ORIGIN`                      | _(derived)_  | Fixed origin (e.g. `https://example.com`). Required for same-origin WebSockets unless you use native TLS, a trusted `HOST_HEADER` or an authenticating `upgrade()` hook.                                                                                                                                                                          |
| `CANONICAL_HOST_ALIASES` | _(disabled)_ | Comma-separated host authorities redirected to `ORIGIN` with 308 before static, prerendered and SSR handling. Example: `www.example.com,preview.example.com:8443`. Matching ignores case and preserves explicit ports; no wildcards. `ORIGIN` must be an HTTP(S) origin without credentials, path, query or fragment and cannot be listed as an alias. |
| `SSL_CERT`                    | -            | Path to TLS certificate file                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `SSL_KEY`                     | -            | Path to TLS private key file                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `SSL_CIPHER_POLICY` | `aead` | TLS 1.2 ECDHE AEAD-only cipher policy; `compatibility` explicitly retains native defaults. TLS 1.3 is unchanged. An empty or unknown value stops startup, even without TLS configured. |
| `SSL_WATCH`                   | `1`          | Hot-reload the cert on disk change (SNI swap, no restart); `0` disables                                                                                                                                                                                                                                                                                                                                                                                                            |
| `SSL_RELOAD_DEBOUNCE_MS`      | `500`        | Debounce (ms) for the cert-reload watcher                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `SSL_SNI_HOSTS`               | _(cert SAN)_ | Comma-separated SNI host override for cert hot-reload                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `PROTOCOL_HEADER`             | -            | Header for protocol detection (e.g. `x-forwarded-proto`)                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `HOST_HEADER`                 | -            | Header for host detection (e.g. `x-forwarded-host`)                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `PORT_HEADER`                 | -            | Header for port override (e.g. `x-forwarded-port`)                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `ADDRESS_HEADER`              | -            | Header for client IP (e.g. `x-forwarded-for`)                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `XFF_DEPTH`                   | `1`          | Position from right in `X-Forwarded-For`, counted across every `X-Forwarded-For` line of the request (a proxy that appends its own line per hop, as HAProxy's `option forwardfor` does, is counted the same as one comma-joined line). Trailing `:port` on IPv4 and brackets/optional `:port` on IPv6 are stripped from each entry (non-address tokens such as `unknown` stay verbatim and count as unlisted). With `TRUSTED_PROXIES` set, the resolver walks present entries from the right up to `XFF_DEPTH` and returns the first unlisted hop, falling back to the effective transport address only if every entry in a short chain is listed; without `TRUSTED_PROXIES`, a chain shorter than `XFF_DEPTH` falls back to the effective transport address |
| `TRUSTED_PROXIES`             | -            | Comma-separated proxy IPs/CIDRs; when set, PROXY protocol is honored only from a listed peer, `ADDRESS_HEADER` only when the peer, the PROXY-protocol source and each `X-Forwarded-For` entry `XFF_DEPTH` skips are listed, and `HOST_HEADER`, `PROTOCOL_HEADER` and `PORT_HEADER` only when the peer and the PROXY-protocol source are listed. A nonempty value naming no proxy stops startup                                                                                                                                                                                                                                                                                                                                                                   |
| `PROXY_PROTOCOL`              | -            | `1` accepts a PROXY protocol v2 preamble as the client address (combine with `TRUSTED_PROXIES`)                                                                                                                                                                                                                                                                                                                                                                                    |
| `BODY_SIZE_LIMIT`             | `512K`       | Max request body size in bytes. Supports `B`, `K`/`KB`, `M`/`MB`, and `G`/`GB` with powers of 1024 for the larger units. A complete numeric literal takes precedence, so `0xBB` is 187 bytes. |
| `SHUTDOWN_DELAY_MS`           | `0`          | Milliseconds to keep serving after readiness flips to 503, so a load balancer can deregister this instance before its sockets close. Only applies to `SIGTERM` / `SIGINT` (in cluster mode the primary waits it once for the whole fleet). `0` is correct outside Kubernetes-style rolling deploys                                                                                                                                                                                 |
| `SHUTDOWN_TIMEOUT`            | `30`         | Seconds the whole shutdown sequence may take, measured from the end of `SHUTDOWN_DELAY_MS`: the `shutdown` hook, the in-flight request drain and the `sveltekit:shutdown` listeners share this one budget. When it expires the close path continues, the phase that ran out is named in the log, and the process exits. `0` means no budget at all - every phase is awaited for as long as it takes, so a hook that never settles holds the process until a second stop signal or the supervisor forces it to exit |
| `RECONNECT_DISPERSAL_MS`      | `5000`       | Graceful-shutdown reconnect dispersal window (ms); `0` disables the advisory                                                                                                                                                                                                                                                                                                                                                                                                       |
| `CLUSTER_WORKERS`             | -            | Number of worker threads (or `auto` for CPU count)                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `CLUSTER_MODE`                | _(auto)_     | `reuseport` (Linux default) or `acceptor` (other platforms)                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `CLUSTER_RELAY_RING_KB`       | `256`        | Shared-memory relay ring size per direction per worker (KB). The cross-worker publish fan-out rides SharedArrayBuffer rings instead of structured-clone `postMessage`; `0` falls back to `postMessage`, whose queues carry no per-worker spill ceiling - the two rows below it describe the ring only, while `CLUSTER_RELAY_MAX_FRAME_KB` applies to both                                                                                                                          |
| `CLUSTER_RELAY_MAX_PENDING_KB` | `4096`       | Maximum producer spill retained for one receiving worker after its relay ring fills (KB). Crossing it quarantines and cleanly restarts that lagging worker instead of growing the primary without bound                                                                                                                                                                                                                                                                          |
| `CLUSTER_RELAY_MAX_PENDING_MS` | `5000`       | Maximum age of the oldest producer spill for one receiving worker (ms). A small spill that remains stuck past this ceiling triggers the same quarantine even without another publish. Measured from the last time that worker made drain progress, so a worker that is behind but still reading is not quarantined for being slow. A worker still booting is not judged at all: the primary hands it no relay frames until it reports its reader live, so its ring stays empty however long its `init` hook takes |
| `CLUSTER_RELAY_MAX_FRAME_KB`  | `CLUSTER_RELAY_MAX_PENDING_KB` | Largest serialized envelope a worker will hand to the cluster relay (KB). This is the SENDER's ceiling and answers a different question from the two above: those describe a receiving worker that has stopped draining, this describes one frame that is too large to carry, which is not any worker's fault. It is decided once per publish, so every worker gets the same answer and none is left silently one frame behind. `publish` and `batched` refusals retain local subscriber delivery; `relayCoalesced` performs no local subscriber delivery and refused coalesced values reach no sibling workers. Every refusal is reported as `cluster-relay.frame-refused`, consumes no relay ordinal, and leaves sibling gap tracking and topic epochs intact. Applies whether or not the rings are enabled. `0` disables it. When raising it, keep `CLUSTER_RELAY_MAX_PENDING_KB` a few times the largest frame actually relayed - an admitted near-ceiling frame occupies most of a peer's spill budget while it drains, so at the default 1:1 coupling, sustained traffic behind such a frame can cross the byte ceiling on a peer that is merely behind, not stalled. Measured in serialized UTF-8 bytes. Small envelopes need only a string-length check. |
| `RESTART_ON_STATE_DIVERGENCE` | -            | Set to `1` to terminate a worker the primary detects as diverged (see [Cross-worker state-divergence detection](#cross-worker-state-divergence-detection)). Default: log + metric only                                                                                                                                                                                                                                                                                             |
| `STATE_HASH_EPOCH_MS` | `0` | Width in milliseconds of the interval the cluster primary uses to group worker state hashes. `0` uses twice the worker's reporting interval. Set `websocket.stateHashIntervalMs` to enable reporting. |
| `WORKER_BOOT_TIMEOUT_MS`      | `60000`      | Clustered mode: how long a worker may run its `init` hook before the primary treats a non-acking boot as wedged and escalates the slot. A healthy async init keeps acking the primary's heartbeats and is never affected regardless of how long it takes; only a boot that blocks the event loop (a sync loop / native hang) and stops acking hits this deadline. `0` disables it; a value below two heartbeat intervals (20s) is raised to that floor                             |
| `WS_DEBUG`                    | -            | Set to `1` to enable structured WebSocket debug logging: one line per upgrade outcome (`runtime.websocket-upgrade.admitted` with the session id and whether admission pacing deferred it, `.refused` with the HTTP status and the refusing gate, `.aborted` when the client left while the upgrade waited), each carrying only the request id and an address class, with `addressSource` saying whether it is the transport peer's (refusals before the headers are read) or the client address the proxy settings resolve, plus open, close, subscribe and publish                                                                |

### Graceful shutdown

Readiness, liveness and accepting new connections are three separate things, and the shutdown sequence moves them at three different moments.

On `SIGTERM` or `SIGINT`, the server:

1. Reports **not ready** - `readinessCheckPath` (default `/readyz`) answers `503` with the body `draining`, so a load balancer stops routing new work here. The server keeps accepting and serving; liveness (`healthCheckPath`, default `/healthz`) keeps answering `200`, so a liveness probe never restarts an instance that is shutting down on purpose.
2. Waits `SHUTDOWN_DELAY_MS` (default `0`) for that readiness change to propagate to the balancer. Still accepting throughout.
3. Runs the `hooks.ws` `shutdown` hook, then closes the listen socket and sends every WebSocket client a clean `1001 Going Away`.
4. Waits for in-flight SSR requests to finish. On SSR and admin requests, `request.signal` aborts on a client disconnect for GET and HEAD, and while a request body is still arriving. Once a body has arrived in full, including a form post without fields, a disconnect leaves the signal active so the action can finish. When the shutdown budget runs out, the signal aborts with a reason naming the shutdown even if the body arrived in full.
5. Runs the `sveltekit:shutdown` listeners on `process` and **awaits** them, so a database pool close or a final durable write completes before the process goes away.
6. Exits.

Steps 3 to 5 share ONE budget, `SHUTDOWN_TIMEOUT` seconds (default 30), which starts after the delay in step 2. Application code runs in steps 3 to 5, and none of it can hold the process past that budget: when it expires the sequence continues, the phase that ran out is named on stderr, and the exit still happens. The hook and the listeners receive an `AbortSignal` and the deadline, and each request still open has its own `request.signal` aborted, so all of them can give up cleanly on their own terms.

Set `SHUTDOWN_TIMEOUT=0` to remove the automatic deadline: all three phases are awaited to completion, and the hook receives `signal: null, deadline: null`. A hook that never settles holds the process until an operator forces it to exit, so the server logs that it is running without a budget.

A second `SIGTERM` or `SIGINT` forces shutdown, including during initialization or the load-balancer delay. It aborts outstanding request signals, bypasses unfinished hooks and cleanup, and exits with status 1. In a cluster, workers first close their own native handles; a worker that cannot respond reaches the existing five-second `SIGKILL` fallback. The first signal retains the normal graceful shutdown behavior.

Readiness also stays `503` during **startup**: the listen socket is bound before your `init` hook runs (so arriving connections are queued by the kernel rather than refused), and readiness only turns green once `init` has resolved. An `init` that throws never turns it green at all. The 503 body is the state itself - `starting` while booting, `draining` once shutdown has begun - so a rolling deploy is readable from the probe alone.

Connected WebSocket clients are advised to reconnect on a jittered schedule before the socket closes, so a draining node's clients scatter across `RECONNECT_DISPERSAL_MS` (default 5000ms) instead of all reconnecting at once and stampeding the replacement node. Set `RECONNECT_DISPERSAL_MS=0` to restore the exact legacy shutdown. To drain a node without shutting it down (e.g. ahead of a rolling deploy), call `platform.adviseReconnect({ windowMs })` yourself - it broadcasts the advisory (optionally to a `filter`ed subset) and returns the count advised.

```js
// Register once in server code, for example in src/hooks.server.js.
import { onShutdown } from "svelte-adapter-uws/shutdown";

const dispose = onShutdown(async (reason, { signal, deadline }) => {
  console.log(`Shutting down: ${reason}`);
  await db.close();
});
```

The built server awaits this listener after the request drain. Call `dispose()` to
unregister it. `signal` and `deadline` are both `null` when `SHUTDOWN_TIMEOUT=0`.
Existing `process.on("sveltekit:shutdown", listener)` registrations still work.

```js
// Or, closer to the app, in src/hooks.ws.js - this one runs BEFORE the socket
// closes, which is where flushing app state belongs.
export async function shutdown({ platform, reason, signal, deadline }) {
  await flushMetrics({ signal });
}
```

### Examples

```bash
# Simple HTTP
node build

# Custom port
PORT=8080 node build

# Behind nginx
ORIGIN=https://example.com node build

# Behind a proxy with forwarded headers
PROTOCOL_HEADER=x-forwarded-proto HOST_HEADER=x-forwarded-host ADDRESS_HEADER=x-forwarded-for node build

# Native TLS
SSL_CERT=./cert.pem SSL_KEY=./key.pem node build

# Everything at once
SSL_CERT=./cert.pem SSL_KEY=./key.pem PORT=443 HOST=0.0.0.0 BODY_SIZE_LIMIT=10M SHUTDOWN_TIMEOUT=60 node build
```

When TLS is configured the server hot-reloads the certificate: a renewed cert on disk (certbot / cert-manager) is picked up automatically and served on new handshakes without re-binding the listen socket or dropping live connections. At boot nothing changes - the boot cert is served by the plain TLS context, exactly as with `SSL_WATCH=0`. Only when the cert on disk genuinely changes (its fingerprint differs from the one being served) is the renewed cert registered as a uWS SNI server name for its SAN host(s), with the server's full route set mirrored onto it, so SNI-matching clients get the fresh cert and identical routing. The cert + key are validated before the swap, so a half-written file keeps the previous cert. Set `SSL_WATCH=0` to opt out. A non-SNI / unmatched-SNI client keeps the boot-time cert until a restart (the uWS default context is static). This works in clustered modes too: the primary watches the cert directory and broadcasts the reload to every worker, and each worker validates and fingerprint-gates its own swap, so a renewed cert is served live across the whole cluster without a restart.

Both the certificate directory and its parent must permit filesystem watching; the parent watch detects directory removal, replacement and movement. A watch failure disables hot reload until the path or permissions are fixed and the process restarts. A failed reload keeps the previous certificate, which protects availability and also hides the failure - renewal is dead while every probe stays green. So while the reload path is degraded (the watcher failed to start, the certificate on disk did not validate, or a swap failed mid-apply), the server re-reports it hourly on stderr together with the served certificate's expiry and remaining validity, once that certificate is within 14 days of expiring. Readiness is deliberately not tied to certificate expiry: a fleet that takes itself out of rotation over an expiring certificate removes a service that is still serving.

---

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

---

## Svelte 4 support

This adapter supports both Svelte 4 and Svelte 5. All examples in this README use Svelte 5 syntax (`$props()`, runes). If you're on Svelte 4, here's how to translate:

The oldest declared major has a committed, independently locked application
profile. This row is generated from that fixture's package metadata:

<!-- svelte-support:start -->
| Profile | Svelte | SvelteKit | Vite plugin | Vite | Type checker | Node |
|---|---|---|---|---|---|---|
| Locked Svelte 4 | `4.2.20` | `2.70.4` | `3.1.2` | `5.4.21` | `4.7.7` | `22.23.4` |

Run the type/store, build, HTTP, and WebSocket checks in a clean clone of this repository.
The preflight runs before the first check so an unmet Node, platform or native
prerequisite stops here rather than inside a later build:

```bash
cd test/fixtures/svelte4
npm ci --install-links
npm exec -- svelte-adapter-uws-preflight
npm run check
npm run build
npm run smoke
```
<!-- svelte-support:end -->

**Svelte 5 (used in examples)**

```svelte
<script>
  import { crud } from 'svelte-adapter-uws/client';

  let { data } = $props();
  const todos = crud('todos', data.todos);
</script>
```

**Svelte 4 equivalent**

```svelte
<script>
  import { crud } from 'svelte-adapter-uws/client';

  export let data;
  const todos = crud('todos', data.todos);
</script>
```

The only difference is how you receive props. The client store API (`on`, `crud`, `lookup`, `latest`, `count`, `once`, `status`, `connect`) works identically in both versions - it uses `svelte/store` which hasn't changed.

---

**WebSocket deep dive**

## WebSocket handler (`hooks.ws`)

### No handler needed (simplest)

With `websocket: true`, a built-in handler accepts all connections and handles subscribe/unsubscribe messages from the client store. No file needed.

> **Note:** `websocket: true` only sets up the server side. To actually receive messages in the browser, you need to import the client store (`on`, `crud`, etc.) in your Svelte components. Without the client store, the WebSocket endpoint exists but nothing connects to it.

### Auto-discovered handler

Create `src/hooks.ws.js` (or `.ts`, `.mjs`) and it will be automatically discovered - no config needed. Top-level `__proto__` and native WebSocket method names are dropped from upgrade user data. See [upgrade refusal accounting](./docs/adapter-options.md#upgrade-refusal-accounting) for HTTP 401 and client retries. The `data` a `message` hook receives and the close hook's `message` belong to the hook, so an async hook may read them after an `await`.

**src/hooks.ws.js**

```js
// Called during the HTTP -> WebSocket upgrade handshake.
// Return an object to accept (becomes ws.getUserData()).
// Return false to reject with 401.
// Omit this export to accept all connections.
export async function upgrade({ headers, cookies, url, remoteAddress }) {
  const sessionId = cookies.session_id;
  if (!sessionId) return false;

  const user = await validateSession(sessionId);
  if (!user) return false;

  // Whatever you return here is available as ws.getUserData()
  return { userId: user.id, name: user.name };
}

// Called when a connection is established
export function open(ws, { platform }) {
  const { userId } = ws.getUserData();
  console.log(`User ${userId} connected`);

  // Subscribe this connection to a user-specific topic
  ws.subscribe(`user:${userId}`);
}

// Called when a message is received.
// Note: subscribe/unsubscribe messages from the client store are
// handled automatically BEFORE this function is called.
//
// `msg` is the JSON-parsed envelope when the adapter parsed the frame
// for control-message routing but no control type matched (i.e. it
// looks like `{"type":"<custom>",...}` from a plugin). The adapter
// already did `TextDecoder + JSON.parse` once during routing, so this
// avoids a second parse on the dispatch path. `msg` is `undefined`
// for binary frames, prefix-miss frames, parse failures, and frames
// that parse to anything but a plain object (an array included).
export function message(ws, { data, isBinary, msg }) {
  if (msg) {
    // Already-parsed JSON object envelope - dispatch by msg.type
    console.log("Got envelope:", msg);
    return;
  }
  // Binary or non-envelope text frame - decode manually
  console.log("Got raw frame, byteLength:", data.byteLength);
}

// Called when a client tries to subscribe to a topic (optional)
// Return false to deny the subscription
export function subscribe(ws, topic, { platform }) {
  const { role } = ws.getUserData();
  // Only admins can subscribe to admin topics
  if (topic.startsWith("admin") && role !== "admin") return false;
}

// Called when a client unsubscribes from a topic (optional). Clean up per-topic
// state here; it is fire-and-forget, a returned promise is not awaited. A throw
// or a rejection is reported as ADAPTER-ERR-UNSUBSCRIBE-HOOK and the connection survives.
export function unsubscribe(ws, topic, { platform }) {
  console.log(`Unsubscribed from ${topic}`);
}

// Called when the connection closes. The context carries per-connection
// stats (id / duration / messagesIn / messagesOut / bytesIn / bytesOut)
// alongside `code` / `message` / `leave` / `subscriptions`. Counters are only
// populated when this hook is exported - the adapter skips the
// per-connection bookkeeping otherwise to keep the hot path zero-cost.
export function close(
  ws,
  {
    code,
    id,
    duration,
    messagesIn,
    messagesOut,
    bytesIn,
    bytesOut,
    subscriptions,
  },
) {
  const { userId } = ws.getUserData();
  console.log(
    `User ${userId} (session ${id}) disconnected after ${duration}ms ` +
      `(${messagesIn} in / ${messagesOut} out, ${bytesIn} / ${bytesOut} bytes, ` +
      `topics: ${[...subscriptions].join(", ")})`,
  );
}

// Called when backpressure has drained (optional, for flow control)
export function drain(ws, { platform }) {
  // You can resume sending large messages here
}

// Called when a reconnecting client asks for what it missed, with the
// per-topic seq numbers it last saw, for topics it may read (see Session
// resume). Use this to fill the disconnect gap, typically by replaying
// buffered events. Optional - without this hook, reconnects
// still work; the client just falls through to live mode.
export function resume(ws, { sessionId, lastSeenSeqs, platform }) {
  for (const [topic, sinceSeq] of Object.entries(lastSeenSeqs)) {
    replay.replay(ws, topic, sinceSeq, platform);
  }
}
```

### Session resume

On every WS open, the server stamps a session id and announces it to the client (`{"type":"welcome","sessionId":"..."}`). If the socket refuses the welcome frame, the adapter releases the connection permit and closes with code 1011 before either the application `open` or `close` hook runs. A welcome queued by the transport under backpressure counts as accepted. The client stores the id in `sessionStorage` (keyed per ws path) and tracks the highest `seq` it has seen for each topic.

Server-side integrations can read that adapter-owned transport id without
loading test helpers or reaching into `ws.getUserData()` symbols:

```js
import { connectionSessionId } from "svelte-adapter-uws/connection";

const id = connectionSessionId(ws); // string | undefined
```

The session id is client-visible resume
metadata, changes with the transport session, and must not be treated as an
application authentication identity. The subpath loads one import-free module beyond itself, the close contract it also exports: the leave and revocation codes and `mayHoldAfterClose(ctx)` ([held state](./docs/plugins.md#leave-revocation-and-held-state)).

When the connection drops and the client reconnects, the bundled client resubscribes with the last seq it saw per topic attached (`recover`), and the server runs your `resume` hook for those topics before each one goes live. Older and third-party clients can instead send one whole-session `{"type":"resume", sessionId, lastSeenSeqs, lastSeenEpochs?}` frame, which the server acks with `{"type":"resumed"}` once your hook returns. Either way, if you export a `resume` hook you receive `(ws, { sessionId, lastSeenSeqs, lastSeenEpochs, platform })` and can replay any events the client missed during the disconnect window. The topics in `lastSeenSeqs` are named by the client. On an explicit `recover` resubscribe each topic has passed that subscribe's own authorization with a non-negative integer offset. On the whole-session `resume` frame, which subscribes nothing, only entries whose value is a non-negative safe integer are served or kept; invalid values are filtered out, and if no topics remain in `lastSeenSeqs` the hook is not called (the server still sends `resumed`). With a `resume` hook exported on that whole-session frame: a topic the connection already holds is handed to your hook at once; while any authorization is in force (any truthy `subscribe` or `subscribeBatch` export, a plugin's or non-function export included, or `authorizeWireSubscribe` armed) any other topic is kept for the client's next subscribe frame naming it, which takes it and, when it carries a `ref` and no `recover` field, authorizes the topic and recovers it the way a `recover` resubscribe does (a subscribe frame naming the topic uses the kept offset up whatever it does with it, except that a `RATE_LIMITED` or `BATCH_OVERFLOW` refusal, which asks the client to send it again, leaves the topic kept for the retry, unless another entry of the same `subscribe-batch` recovered and landed it), so your subscribe hook never runs for the resume frame itself; with no authorization in force any valid topic is handed over at once. A plugin channel such as `__group:*` that the connection does not hold is always kept that way. A malformed name, or another `__`-prefixed one without `allowSystemTopicSubscribe`, that the connection does not hold is refused; a refused topic is left out of `lastSeenSeqs` and `lastSeenEpochs` and answered with a `__replay:{topic}` `denied` event carrying the reason, so the client re-snapshots it instead of trusting the ack. A topic handed over at once may already be live, so its gap-fill can interleave with live frames; order them by `seq`. `lastSeenEpochs` carries integer epochs for topics that are also in `lastSeenSeqs`. The hook receives each served offset even when its epoch is omitted. `sessionId` is the id the client presents from its previous connection's welcome on the whole-session frame, and the current connection's own id on a `recover` resubscribe. Nothing verifies a presented id, so use it to correlate sessions, never as an identity.

Without a `resume` hook the protocol is still safe: the server acks the resume frame, the client falls through to live mode, and your app behaves the same as a cold connect.

The session id is per-process and per-connection. It does not persist across server restarts; a client presenting a session id the server has never seen receives the same `resumed` ack and falls through.

#### Detecting a reset seq space (per-topic epoch)

The in-memory seq counters live in process memory and restart at 1 on every server boot. A client that reconnects to a freshly restarted process and presents an old `lastSeenSeqs[topic]` would, if gap-filled naively, be served a brand-new seq space as if it were a continuation - silently skipping or duplicating state. To detect this, each `subscribed` ack carries an `epoch`: the current generation of that topic's seq space. The client tracks it per topic and presents it back as `lastSeenEpochs` (parallel to `lastSeenSeqs`) on resume.

In your `resume` hook, compare each presented epoch to the live one via `platform.topicEpoch(topic)`. When you CHANGE a topic's seq authority - move it from the counter to an external allocator, repoint it at a different partition, reset the store behind it - call `platform.bumpTopicEpoch(topic)` on each worker where the change lands: it mints that topic a fresh generation (the same machinery a confirmed relay loss uses), so every offset recorded under the old authority mismatches at its next resume and cold-rehydrates instead of gap-filling from a seq space that no longer continues it. The in-memory replay plugin does this itself whenever it restarts a topic's sequence (eviction, clear; see its [sequence generations](docs/plugins.md#sequence-generations)). A bumped topic never answers its old generation again: each worker keeps the last 4096 minted epochs exactly, and when one is dropped to make room, a 65536-bucket counter table gives that topic a derived generation instead of the process one. This is a deliberate trade toward safety - every mismatch fails safe (a cold rehydrate, never a foreign history) - and it has a cost once more topics are bumped than the 4096 table holds: each further bump sends about 1/65536 of all other topics' next resume to a cold rehydrate (about 1.5% after 1000 such bumps, 14% after 10000). Bounded topic sets never reach it; for the replay plugin, size `maxTopics` above the working set so evictions stay rare. Then compare:

```js
export function resume(ws, { lastSeenSeqs, lastSeenEpochs, platform }) {
  for (const [topic, sinceSeq] of Object.entries(lastSeenSeqs)) {
    const presented = lastSeenEpochs?.[topic];
    if (presented !== undefined && presented !== platform.topicEpoch(topic)) {
      // The seq space reset since the client last saw it. Re-read this topic
      // from the source of truth instead of replaying a reset space against a
      // stale offset (e.g. signal a cold-rehydrate on '__replay:' + topic).
      continue;
    }
    replay.replay(ws, topic, sinceSeq, platform); // match: gap-fill as usual
  }
}
```

The epoch is strictly additive. An old client omits it (and an old server omits the ack field); a missing epoch is treated as a match, so resume behaves exactly as before. In a single worker every topic shares the one per-process generation, so a restart cold-rehydrates every tracked topic at once - correct, since the whole in-memory seq map reset together.

### Subscribe acknowledgements

When the client subscribes, it includes a numeric `ref` so the server can ack with the result:

- `{"type":"subscribed", topic, ref, epoch}` - subscription accepted. `epoch` is the current generation of the topic's seq space (see [Detecting a reset seq space](#detecting-a-reset-seq-space-per-topic-epoch)); old clients ignore it.
- `{"type":"subscribe-denied", topic, ref, reason}` - subscription rejected. `reason` is one of the canonical codes `'UNAUTHENTICATED'`, `'FORBIDDEN'`, `'INVALID_TOPIC'`, `'RATE_LIMITED'`, `'INTERNAL_ERROR'`, or any custom string the server's `subscribe` hook returned.

The denial is surfaced on the client through the `denials` store. Show it as a banner, route to a login page, anything you like:

```svelte
<script>
  import { denials } from 'svelte-adapter-uws/client';
</script>

{#if $denials}
  <p class="error">Cannot subscribe to {$denials.topic}: {$denials.reason}</p>
{/if}
```

The server's `subscribe` hook controls denial reasons:

```js run
export function subscribe(ws, topic, { platform }) {
  const { userId, role } = ws.getUserData();
  if (!userId) return "UNAUTHENTICATED"; // -> subscribe-denied
  if (topic.startsWith("admin") && role !== "admin") {
    return "FORBIDDEN";
  }
  // omit / return undefined / return true -> subscribed
}
```

The client automatically retries only `RATE_LIMITED` by default (see
[Capacity model](#capacity-model)). If a temporary database or session-store
failure can make `subscribe` or `subscribeBatch` throw, opt into retries
before creating any stores with `connect({ retryDenied: ['INTERNAL_ERROR'] })`.
Omitting `retryDenied` or passing `[]` keeps the default. Any other list
throws a `TypeError`.

Each retry sent to the server runs authorization again. A topic can retry
`INTERNAL_ERROR` on its first three retry attempts and `RATE_LIMITED` on
its first six. The two reasons share a counter. The first retry group waits
250 to 500 ms, then the delay range doubles at each step. Topics at the same
step retry together, including their recovery offsets after reconnect.
If the lease queue is full, a dropped retry consumes one attempt. The
client schedules the next step if the topic has attempts left. Every
denial still reaches `denials`, even if a later attempt succeeds.

`FORBIDDEN`, `UNAUTHENTICATED`, `INVALID_TOPIC` and custom reasons are final.
Reserve `INTERNAL_ERROR` for failures you want to retry if you enable this
option. Releasing the last listener, closing the socket or receiving a final
decision cancels pending retries. A new connection starts fresh.

Old clients that send `subscribe` without a `ref` get no ack frame (silent allow / silent deny, as before), with one exception: a subscribe that carries `recover` while the server has a resume hook is asking for history, the one reply a client must correlate, so sending it without a `ref` is refused with `{"type":"error","code":"RECOVER_REQUIRES_REF","topic":...}` instead of dying silently on some later gate (`topic` is `null` when a `subscribe-batch` frame is refused whole). The bundled client stamps a `ref` on every path, so only hand-rolled clients ever see it - and a hand-rolled client replaying an offset with no way to hear the answer is a bug worth failing loudly. Old servers that ignore `ref` don't break new clients - they just don't emit acks; the client sees no entry in `denials` and treats the subscription as active.

`subscribe-batch` works the same way: one ack frame per topic in the batch, all sharing the batch's single `ref`.

For batch subscribes (typically the resubscribe-on-reconnect path) you can opt into a single-call `subscribeBatch` hook instead of paying N `subscribe` calls. The framework calls it once with all pre-validated topics and applies the returned per-topic decisions:

```js
export async function subscribeBatch(ws, topics, { platform }) {
  const { userId } = ws.getUserData();
  // One DB query for all topics instead of N
  const allowed = await db.allowedTopics(userId, topics);
  const allowedSet = new Set(allowed);
  const denials = {};
  for (const topic of topics) {
    if (!allowedSet.has(topic)) denials[topic] = "FORBIDDEN";
  }
  return denials; // omit a topic -> allow; false -> FORBIDDEN; string -> that reason
}
```

The framework awaits `subscribeBatch` before applying its decisions. If the
hook throws or its promise rejects, every topic passed to it is denied with
`INTERNAL_ERROR`. If you export only `subscribe`, the framework calls it once
per topic.

### Message protocol

The adapter uses a JSON envelope format for all pub/sub messages: `{ topic, event, data, seq? }`. Control messages from a client (`subscribe`, `unsubscribe`, `subscribe-batch`, and the whole-session `resume` older clients send) use `{ type, topic, ref? }`, `{ type, topics, ref? }`, or `{ type, sessionId, lastSeenSeqs }`. The server emits `{"type":"welcome","sessionId":"..."}` on open, `{"type":"resumed"}` after a resume frame, and `{"type":"subscribed",...}` / `{"type":"subscribe-denied",...}` per topic when the client supplied a `ref`.

To avoid JSON-parsing every incoming message, the handler uses an 8-byte prefix check: compact control messages start with `{"type":`, while user envelopes (`{"topic":`) and other application JSON frames do not match and skip `JSON.parse` entirely. Control-shaped frames (`{"type":`) at or above 8 KiB are rejected with `CONTROL_FRAME_TOO_LARGE` without parsing, while non-control application text frames pass through up to `maxPayloadLength`.

For the complete frame-by-frame wire contract - every control frame, the capability table, the binary `0x03` and `0x04` payload layouts, and the resume model - see [PROTOCOL.md](PROTOCOL.md). It is the spec a non-JavaScript client implements against; this section is the at-a-glance summary.

### Topic validation

Topics submitted by clients are validated before being accepted:

- Must be between 1 and 256 UTF-16 code units (an astral symbol such as an emoji costs two, matching the `maxTopicLength` caps in the cursor and throttle plugins)
- Default accept set is printable ASCII (0x20-0x7E) excluding `"` and `\`. Control bytes, line separators (U+2028/U+2029), bidirectional overrides (U+202E), the byte-order mark, and other non-ASCII runes are rejected at the wire boundary so log dashboards and admin UIs see a clean, greppable topic name. Apps that legitimately accept non-ASCII topic names from clients can opt in via `websocket.allowNonAsciiTopics: true` (always-illegal `"` and `\` remain rejected, and so do unpaired surrogates, which have no UTF-8 encoding and would reach the client as a different name than the one that was subscribed to). The opt-in widens the letters and nothing else: with it on, a topic may again contain a bidirectional control or the byte-order mark, so a console that renders topic names back to a human sees whatever the client sent.
- `subscribe-batch` accepts at most 256 topics per message (the client only sends what it was subscribed to before a reconnect)

Topics prefixed with `__` are reserved for framework-internal channels (presence uses `__presence:*`, replay uses `__replay:*`, plus `__signal:*`, `__group:*`, `__rpc`, etc.). Wire-level subscribes to `__`-prefixed topics are rejected with `INVALID_TOPIC`, so a client cannot intercept signals routed to other users or plugin broadcasts. The narrow exception is a namespace registered by a plugin that owns its wire subscription flow: the topic may reach that plugin's hook, but the request still fails unless the hook establishes tracked membership before it returns. Importing the groups plugin therefore does not open arbitrary `__group:*` topics, while its own documented `group.hooks` join can work without disabling the system-topic guard globally. Server-side `platform.subscribe(ws, '__signal:userId')` (the legitimate pattern that `enableSignals` uses) and ordinary `platform.checkSubscribe(ws, topic)` accept system topics and consult the app's subscription hook; the namespace block is on the wire layer only. Validate client-selected topic names before forwarding them to a server API. Advanced apps that intentionally route public topics through the `__` prefix can opt out broadly via `websocket.allowSystemTopicSubscribe: true`.

### Wire-subscribe authorization

By default the adapter is a primitive: any connected client may subscribe to any valid, non-`__` topic, and per-topic authorization is entirely your [`subscribe` hook](#authentication) (with no hook, subscription is open). That is the right default for a building block, but it leaves a gap for a framework that authorizes subscriptions **server-side** - in an RPC handler that runs a guard and then calls `platform.subscribe(ws, topic)` - rather than in a wire hook. In that model a client could still send a raw `{ type: 'subscribe', topic }` frame for a topic it was never granted (a private room, another tenant's channel) and receive its fan-out, because the guard ran only on the server-initiated subscribe, not the client's wire frame.

Set `websocket.authorizeWireSubscribe: true` (or call `platform.authorizeWireSubscribe()` once at startup) to close that gap. With the legacy policy on, a client-initiated `subscribe` / `subscribe-batch` is honored only for a topic the server already authorized for that connection via `platform.subscribe` - unless you export your own `subscribe` / `subscribeBatch` hook, which then decides every topic exactly as before. Two things do _not_ stand the gate down, because neither is your app deciding: a plugin hook you re-export verbatim (presence's and groups' are marked as side effects, so following their READMEs no longer disables the gate for every other topic), and a plugin's own `__`-prefixed channel (a group is joined by subscribing to `__group:<name>`, which that plugin's hook authorizes - the gate defers to it there and nowhere else). Wrap a plugin hook in your own function and it counts as yours again.

Use `websocket.authorizeWireSubscribe: 'strict'` (or require `platform.authorizeWireSubscribe('strict') === 'strict'` at startup) when server grants and an application hook coexist. Strict mode is conjunctive: the topic must already be in that connection's server grant set **and** the hook must allow it. A permissive hybrid hook therefore cannot replace a framework's tenant or room grant, while a restrictive hook can still narrow a grant. Strict arming is latched for the worker lifetime; a later legacy/no-argument call cannot downgrade it.

Server-side `platform.subscribe` establishes a grant through the application hook. Presence and cursor snapshots use `platform.checkSubscribe(ws, topic, { requireGrant: true })`. The socket must hold the base topic when wire authorization is armed, a prefix gate matches, or the app exports a subscription hook without the observer-check opt-in. The bundled stores retry their snapshots after the base subscription is confirmed. An unarmed public deployment can serve unheld snapshots with no app hook or with a side-effect hook explicitly opted in through `markSideEffectHooks(hooks, names, { observerCheck: true })`. Hooks receive `authorizationOnly: true` for that check and must skip joins and other side effects. A framework whose subscriptions are all server-initiated (like [`svelte-realtime`](https://github.com/lanteanio/svelte-realtime), which authorizes each subscription in its stream RPC) requires strict mode automatically. A client that attaches server-managed topics uses `setTopicManaged(topic)` from `svelte-adapter-uws/client`; every holder of that topic then waits for server authorization, including ordinary holders remaining after a managed holder releases it. A denial does not fall back to a wire subscribe, and managed status ends only when the final holder releases the topic or it is explicitly unsubscribed.

For `npm run dev`, repeat the exact policy on the Vite plugin: `uws({ authorizeWireSubscribe: true })` or `uws({ authorizeWireSubscribe: 'strict' })`. The adapter's `websocket` object is build configuration; it is not copied into the separate plugin instance created by `vite.config.js`. Omitting the flat plugin option therefore leaves the dev server at its documented open default even when the production build is armed.

### Explicit handler path

If your handler is somewhere other than `src/hooks.ws.js`:

```js
adapter({
  websocket: {
    handler: "./src/lib/server/websocket.js",
  },
});
```

Name it here and you are done: the Vite dev plugin reads the value from SvelteKit's resolved configuration (whether it came from `svelte.config.js` or the direct `sveltekit(config)` form), so the module the dev server runs is the module the build bundles. Adapter handler paths keep the adapter's project-working-directory base even when Vite has an explicit `root`. For `handler` and `websocket.metrics`, use a filesystem path as shown above or an explicit SvelteKit alias (plain or `key/*`). SvelteKit 2 also supports `$lib/server/websocket.js`. The `#lib` package import map is for imports in application code. The plugin also accepts a `handler` of its own (`uws({ handler })`); naming a _different_ module on both fails the build rather than one of them quietly winning, and the build log names the module it actually bundled.

### What the handler gets

The `upgrade` function receives an `UpgradeContext`:

<!-- doc-code: fragment reason="illustrative object shape with elided members" -->
```js
{
  headers: { 'cookie': '...', 'host': 'localhost:3000', ... },  // all lowercase
  cookies: { session_id: 'abc123', theme: 'dark' },             // parsed from Cookie header
  url: '/ws?token=abc',                                           // request path + query string
  remoteAddress: '127.0.0.1'                                     // client IP
}
```

Both `WebSocketHandler` and `TestWebSocketHandler` accept `void | Promise<void>` from `open`, `message`, `drain` and `close`. Return the promise directly so the adapter can handle rejections. It awaits each `message` hook inside its callback, which can overlap with later messages. It observes rejections from `open`, `drain` and `close` without waiting for them to finish.

The `subscribe` function receives `(ws, topic)` and can return `false` to deny a client's subscription request. Omit it to allow all subscriptions. An `open`, `message` or `drain` hook that throws, or returns a promise that rejects, costs only its own connection: it is closed with code 1011, default console output prints the stable error id (`ADAPTER-ERR-OPEN-HOOK`, `-MESSAGE-HOOK` or `-DRAIN-HOOK`; [error reference](docs/errors.md)), and registering `setOperationalEventSink` from `svelte-adapter-uws/observability` receives bounded exception details (`name`, `code` and `message`; log inside the hook itself when debugging full stack traces). A failing `close` hook is reported the same way (`ADAPTER-ERR-CLOSE-HOOK`), and the adapter's own cleanup for the connection still runs. Failing `subscribe`, `subscribeBatch`, `unsubscribe` and `resume` hooks report through the same operational event sink (`ADAPTER-ERR-SUBSCRIBE-HOOK`, `-SUBSCRIBE-BATCH-HOOK`, `-SUBSCRIBE-BATCH-RESULT`, `ADAPTER-ERR-UNSUBSCRIBE-HOOK`, `-RESUME-HOOK`, `-RESUME-HOOK-READ`, and `ADAPTER-ERR-RECOVER-HOOK` for subscribe-time recovery). Every other connection on the worker keeps being served, and `createTestServer` and `vite dev` contain and report these hook failures the same way.

The `ws` object in `open`, `message`, `close`, and `drain` is a [uWebSockets.js WebSocket](https://github.com/uNetworking/uWebSockets.js). Key methods:

- `ws.getUserData()` - returns whatever `upgrade` returned
- `ws.subscribe(topic)` - subscribe to a topic for `app.publish()`
- `ws.unsubscribe(topic)` - unsubscribe from a topic
- `ws.send(data)` - send a message to this connection
- `ws.end(code?, reason?)` - close with a close frame the client reads: `code` must be 1000-1003, 1007-1014 or 3000-4999 (anything else throws a `TypeError`, as does a reason without a code), and a reason over 123 UTF-8 bytes is shortened at a character boundary. `ws.close()` drops the connection with no close frame, so the client reads 1006 and reconnects

---

## Authentication

The browser sends the applicable cookies to WebSocket authentication, including sessions set by your SvelteKit app with `cookies.set()`. Both paths select the first value of a repeated name. SvelteKit 3 routes using `cookie` 2.x preserve surrounding double quotes in a cookie value. WebSocket authentication removes those quotes. A `__Host-` prefixed session cookie with `Secure`, `Path=/` and no `Domain` attribute keeps the browser's cookie scope on the issuing host. In the native runtime, cookie parsing starts with the header value already normalized by uWebSockets.js.

Here's the full flow from login to authenticated WebSocket:

### Step 1: Login sets a cookie (standard SvelteKit)

**src/routes/login/+page.server.js**

```js
import { authenticate, createSession } from "#lib/server/auth.js";

export const actions = {
  default: async ({ request, cookies }) => {
    const form = await request.formData();
    const email = form.get("email");
    const password = form.get("password");

    const user = await authenticate(email, password);
    if (!user) return { error: "Invalid credentials" };

    const sessionId = await createSession(user.id);

    // This cookie is automatically sent on WebSocket upgrade requests
    cookies.set("session", sessionId, {
      path: "/",
      httpOnly: true,
      sameSite: "strict",
      secure: true,
      maxAge: 60 * 60 * 24 * 7, // 1 week
    });

    return { success: true };
  },
};
```

### Step 2: WebSocket handler reads the same cookie

**src/hooks.ws.js**

```js
import { getSession } from "#lib/server/auth.js";

export async function upgrade({ cookies }) {
  // Same cookie that SvelteKit set during login
  const sessionId = cookies.session;
  if (!sessionId) return false; // -> 401, connection rejected

  const user = await getSession(sessionId);
  if (!user) return false; // -> 401, expired or invalid session

  // Attach user data to the socket - available via ws.getUserData()
  // To refresh the session cookie on connect, use the `authenticate` hook
  // (see "Refreshing session cookies on WebSocket connect" below).
  // `upgradeResponse()` with custom non-cookie headers is also supported:
  // return upgradeResponse({ userId: user.id }, { 'x-session-version': '2' });
  // It throws a TypeError for a header that cannot be written safely - a name
  // outside the RFC 7230 token set or one the handshake writes itself
  // (Connection, Upgrade, Sec-WebSocket-*, Date), a non-string value, or a string
  // outside Node's accepted header class (TAB, printable ASCII, 0x80-0xFF).
  // CR, LF and NUL split or truncate the 101; the other refused controls fail
  // at strict Node-based proxies. The throw takes the hook-error path: 500, no
  // 101. No headers at all is fine: `upgradeResponse(ud, refresh ? h : undefined)`.
  return { userId: user.id, name: user.name, role: user.role };
}

export function open(ws, { platform }) {
  const { userId, role } = ws.getUserData();
  console.log(`${userId} connected (${role})`);

  // Subscribe to user-specific and role-based topics
  ws.subscribe(`user:${userId}`);
  if (role === "admin") ws.subscribe("admin");
}

export function close(ws, { platform }) {
  const { userId } = ws.getUserData();
  console.log(`${userId} disconnected`);
}
```

### Step 3: Client - nothing special needed

**src/routes/dashboard/+page.svelte**

```svelte
<script>
  import { on, status } from 'svelte-adapter-uws/client';

  // The browser sends cookies automatically on the upgrade request.
  // If the session is invalid, the connection is rejected and
  // auto-reconnect will retry (useful if the user logs in later).
  const notifications = on('notifications');
  const userMessages = on('user-messages');
</script>

{#if $status === 'open'}
  <span>Authenticated & connected</span>
{:else if $status === 'connecting'}
  <span>Connecting...</span>
{:else}
  <span>Disconnected (not logged in?)</span>
{/if}
```

### Step 4: Send messages to specific users from anywhere

**src/routes/api/notify/+server.js**

```js
import { json } from "@sveltejs/kit";

export async function POST({ request, platform }) {
  const { userId, message } = await request.json();

  // Only that user receives this (they subscribed in open())
  platform.publish(`user:${userId}`, "notification", { message });

  return json({ sent: true });
}
```

### Why this works

The WebSocket upgrade is an HTTP request. The browser treats it like any other request to your domain - it includes all cookies, follows the same-origin policy, and respects `httpOnly`/`secure`/`sameSite` flags. There's no difference between how cookies reach a `+page.server.js` load function and how they reach the `upgrade` handler.

| What                  | Where                         | Same cookies? |
| --------------------- | ----------------------------- | ------------- |
| Page load             | `+page.server.js` `load()`    | Yes           |
| Form action           | `+page.server.js` `actions`   | Yes           |
| API route             | `+server.js`                  | Yes           |
| Server hook           | `hooks.server.js` `handle()`  | Yes           |
| **WebSocket upgrade** | **`hooks.ws.js` `upgrade()`** | **Yes**       |

### Custom 101 response headers (`svelte-adapter-uws/upgrade-response`)

Use this server-only helper when the WebSocket handshake needs a safe custom
header. Return the result directly from `upgrade`. On a plain object,
`__upgradeResponse` is ordinary user data. The helper validates header names and
values before the 101 response and reserves `Date` for the server.
Prefer the normal `authenticate` HTTP response for `Set-Cookie` behind strict
proxies such as Cloudflare.

```js run
import { upgradeResponse } from "svelte-adapter-uws/upgrade-response";

export function upgrade() {
  return upgradeResponse({ userId: "u-1" }, { "x-session-version": "2" });
}
```

### Refreshing session cookies on WebSocket connect

For short-lived sessions you often want to rotate the session cookie every time a client connects. Attaching `Set-Cookie` to the 101 Switching Protocols response via `upgradeResponse()` is permitted by [RFC 6455](https://www.rfc-editor.org/rfc/rfc6455.html#section-4.2.2), but delivery depends on the client and every intermediary preserving the handshake response headers; verify header delivery through your deployed path if you choose this approach. The adapter emits a build-time warning when it detects this pattern.

The optional `authenticate` hook runs as a normal HTTP POST **before** the WebSocket upgrade. `Set-Cookie` rides on a standard 2xx response and follows the browser's ordinary HTTP cookie rules; the browser then attaches the refreshed cookie to the upgrade request that follows.

**Step 1: add an `authenticate` export to `hooks.ws.js`**

```js
// src/hooks.ws.js
import { getSession, renewSession } from "#lib/server/auth.js";

// Runs as POST /__ws/auth, before the WebSocket upgrade.
// cookies.set() becomes Set-Cookie on a standard 204 response.
export async function authenticate({ cookies }) {
  const session = await getSession(cookies.get("session"));
  if (!session) return false; // -> 401, client does not open the WebSocket

  const renewed = await renewSession(session);
  cookies.set("session", renewed.token, {
    path: "/",
    httpOnly: true,
    secure: true,
    sameSite: "lax",
    maxAge: 60 * 60 * 24 * 7,
  });
}

// Your existing upgrade() hook stays unchanged - it reads the now-fresh cookie.
export async function upgrade({ cookies }) {
  const session = await getSession(cookies.session);
  if (!session) return false;
  return { userId: session.userId, role: session.role };
}
```

The `authenticate` event exposes the SvelteKit event shape you already know: `{ request, headers, cookies, url, remoteAddress, getClientAddress, platform }`. Return values:

- `undefined` / nothing - success, responds `204 No Content` with any `Set-Cookie` headers from `cookies.set()` (recommended).
- `false` - responds `401 Unauthorized`. The client does not open the WebSocket.
- A full `Response` - its status, headers and body are used, and any `cookies.set()` calls are merged in. A network-error response (`Response.error()`) answers `500` without those headers or cookies. A bodyless `304` reports a declared `Content-Length` only when its decimal numeric prefix is a non-negative safe integer (`42abc` still reports `42`); otherwise the length is omitted. The same length rule applies to endpoint `304` and `HEAD` responses.

Like SvelteKit, `cookies.set()` and `cookies.delete()` require an explicit
`path`, and a relative `path` is resolved against the request URL before it is
serialized (RFC 6265 clients silently discard a relative `Path` attribute).
They default to `HttpOnly`, `SameSite=Lax`, and `Secure` except on plain
HTTP at `localhost`; pass `false` explicitly only when a cookie must weaken one
of those protections.

**Step 2: opt in from the client**

```js run
import { connect } from "svelte-adapter-uws/client";

// Hit /__ws/auth before every WebSocket connect (including reconnects)
connect({ auth: true });

// Or point at a custom path (e.g. behind a Cloudflare Access rule)
connect({ auth: "/api/ws-auth" });
```

With `auth: true` the client runs `fetch('/__ws/auth', { method: 'POST', credentials: 'include' })` before every `new WebSocket(...)` call, including after automatic reconnects. Concurrent connect attempts share a single in-flight preflight. A `429` backs off and honors `Retry-After`; other `4xx` responses are terminal (the user is not authenticated). `5xx` and network errors use the normal reconnect backoff.

**Configuration**

- The default auth path is `/__ws/auth`. Override with `adapter({ websocket: { authPath: '/api/ws-auth' } })`. Vite reads this value and `websocket.path` from the adapter, including through a wrapper adapter. If the plugin also names either path, the values must agree. An unreadable fallback SvelteKit configuration stops startup instead of dropping its paths, environment prefix, or body limits.
- The hook is only mounted when `authenticate` is exported from `hooks.ws` - no runtime cost when unused. In production and Vite it runs without waiting for the request body; read `event.request` if authentication depends on it. A declared length over the endpoint's cap is rejected before the hook. The cap is 64 KiB, or less when `BODY_SIZE_LIMIT` or a `bodyLimits` rule for the path is lower, under Vite as in production. Every body byte counts toward that cap, read or not: past it the endpoint answers 413 once the rest of the body has been read and discarded, and over HTTP/1.1 closes the connection behind that 413 when the body runs more than 8 MiB past the cap. An unread body queues at most 64 KiB before input pauses, with a ten-second pause limit; budget enforcement continues while the hook is still running. The answer to an ignored body waits for the rest of it, the implicit 204 included, and a refusal made before the body is read waits the same way; an answer that cannot carry Connection: close is dropped with the connection when the rest arrives below 16 KiB/s. `event.request.signal` aborts when the client disconnects before the answer is written, whether or not it sent a body, and in production when shutdown stops waiting, so a hook waiting on a slow credential backend can pass it on and stop. A disconnect also cancels the read of a `Response` body the hook returned, and a `Response` returned after the client left is cancelled unread.
- Dev mode (Vite plugin) mirrors the production route on the same path: only that exact path, as written, reaches the hook (another spelling, such as `/__WS/AUTH` or `/__ws/auth/x`, goes on to the app), with the target as the client sent it in `event.url`, an empty `?` dropped as production drops it. Under `server.https`, where Vite terminates TLS and speaks HTTP/2 (before Vite 7.2, HTTP/1.1 when `server.proxy` is set), a same-origin `Origin` is the `https://` one, as under `SSL_CERT` in production, and over HTTP/2 the hook's `headers` carry no pseudo-headers, with `host` taken from `:authority`.
- The endpoint refuses `Sec-Fetch-Site: cross-site` (CSRF defense). A request with an `Origin` passes only when that origin passes `allowedOrigins`; one without passes under `allowedOrigins: '*'`, with `Sec-Fetch-Site: same-origin`, or, when `Sec-Fetch-Site` is absent, with `x-requested-with: XMLHttpRequest`, which the adapter client always stamps. Authentication `OPTIONS` requests receive `405 Method Not Allowed` without CORS approval in production and Vite development, including when Vite enables CORS for other application routes. Native (non-browser) clients that need to reach this endpoint without those headers can opt out via `websocket.authPathRequireOrigin: false`. See [Security configuration](#security-configuration).

---

## Platform API (`event.platform`)

Available in server hooks, load functions, form actions, API routes, and WebSocket hooks (`hooks.ws`).

### `platform.publish(topic, event, data, options?)`

Send a message to all WebSocket clients subscribed to a topic.

Topic and event names must be primitive strings: other values throw `TypeError` without coercion, including when an equivalent string is already cached. Quotes, backslashes, control characters and unpaired surrogates throw `Error` before an envelope is written. This prevents JSON injection, and frames that are not UTF-8, when names are built from dynamic values like user IDs (`platform.publish(\`user:\${id}\`, ...)`). See [text frames](docs/platform-contract.md#text-frames) for what the raw socket a hook receives does.

In cluster mode, the message is automatically relayed to all other workers. Pass `{ seq: false, relay: false }` for volatile events (or an externally allocated `{ seq, relay: false }` for ordered streams) to skip the relay when an external pub/sub source (Redis, Postgres LISTEN/NOTIFY, etc.) already delivers to every worker:

```js
// Redis subscriber running on every worker - relay would cause duplicates
sub.on("message", (channel, payload) => {
  platform.publish(channel, "update", JSON.parse(payload), { seq: false, relay: false });
});
```

In a single-worker built server and `createTestServer`, a default publish stamps a monotonic per-topic `seq` field in the envelope (first publish to a topic is `seq: 1`, then 2, 3, ...). Reconnecting clients can use this to detect dropped frames and resume from where they left off. The Vite development plugin leaves application publish envelopes unsequenced (default, `seq: true`, and explicit numeric/bigint `seq` alike, though invalid values still throw) because the dev server holds no cross-reload sequence counters and HMR reloads would otherwise reset sequences. Use the built server or `createTestServer` to exercise resume offsets. Always pass `{ seq: false }` on external-source gap notices so they have the same meaning on all three platforms. Pass `{ seq: false }` (or `null` - what a nullable column round-trips) to skip stamping for ephemeral or high-cardinality topics where the counter map would grow unbounded. Pass `{ seq: <number> }` or `{ seq: <bigint> }` to stamp an explicit, externally-authoritative sequence instead of the in-memory counter (the counter is left untouched) - the hook a replay backend uses to keep the broadcast frame and its buffer on one sequence space across a restart or across cluster instances. The wire's sequence space is IEEE double, so both spellings are held to the safe-integer range (at most `Number.MAX_SAFE_INTEGER`, 2^53 - 1) - the range that survives the envelope and the binary frame as the value handed in. An id past it - a snowflake, a large Kafka offset - throws instead of rounding, because two neighbouring ids would otherwise collapse onto one seq and leave the client's watermark unable to advance. Keep such an id in the event data and give `seq` an authority inside the range, or offset it by a per-topic base. Any other value - a numeric string, an object - throws naming the legal forms rather than silently drawing the counter:

In a runtime with more than one worker, the implicit counter is refused: separate workers cannot allocate one monotonic topic sequence. Choose `{ seq: false }` for volatile data, or use `{ seq: authoritativeNumber, relay: false }` after an external ordered source (for example one Redis Stream consumer group or database outbox sequencer) has allocated the number and will fan the event to every process. `relay: false` is set by the code that performs that fan-out, on its own local delivery: an application that runs its own subscriber passes it there, while a caller that publishes through a fan-out wrapper passes the seq without `relay` (see the wrapper's documentation). A numeric seq without `relay:false` is also refused: allocation order alone does not serialize the built-in multi-origin relay. The same rule covers `publishWire` and every entry in `publishBatched`. `publishWireBatch` splits it across its two carriers: a numeric `seq` on the OPTIONS is refused outright - one number cannot be one-seq-per-entry, on any topology, whether the call is publishing twenty entries, one, or none - and the authoritative number goes on each ENTRY instead: `{ data, seq }`, validated for the whole batch before anything is stamped or delivered, stamped verbatim without advancing the counter, exactly as the same value would ride `publishWire({ seq: N })`. In a multi-worker runtime the clustered spelling is `{ seq: false, relay: false }` on the options plus a seq on each entry - options renounce the counter, entries carry the authority, and `relay: false` is the same relay-off proof `publishWire` demands.

**Guarantee:** An implicit topic sequence is monotonic only under one runtime
worker. A multi-worker runtime refuses implicit counters and built-in relay of
caller-supplied sequence numbers before delivery.

**Requires:** Use `seq:false` for unordered cluster events, or allocate each
positive sequence and its fan-out through one external authority, and pass
`relay:false` on that fan-out's local delivery (through a wrapper that performs the fan-out, pass the seq without `relay`).

**In the adapter repository**, run `npm exec vitest -- run test/cluster-sequence-policy.test.js test/cluster-sequence-policy-real.test.js`;
the second suite boots real one-worker and two-worker runtimes.

```js
// Skip seq for per-user cursor topics: counter map would grow with users
platform.publish(`cursor:${userId}`, "move", pos, { seq: false });
```

Pass `{ jitterMs }` to de-herd a thundering-herd broadcast: the frame carries a de-herd WINDOW, and each receiving client rolls its own random delay in `[0, jitterMs)` before dispatching, so a broadcast that makes N clients all react ramps across the window instead of spiking at t+0. The outbound fan-out stays a single native publish - the server stamps the window in milliseconds. The wire range is 0 through 60000. Positive values above 60000, including `Infinity`, clamp to 60000. Omitted, nonnumeric, `NaN`, and non-positive values use immediate delivery and omit `j`. `jitterMs` applies to `publish`, `batch`, and `publishBatched`; `publishWire` and `publishWireBatch` ignore it. See [external-source delivery gaps](docs/source-gaps.md) for authoritative reloads after missed changes. An ordinary de-herd broadcast looks like this:

```js
// One reroute event; 50k clients ramp their re-fetch across 5s instead of at once
platform.publish("route:i95-incident", "reroute", detour, { jitterMs: 5000 });
```

```js
// src/routes/todos/+page.server.js
export const actions = {
  create: async ({ request, platform }) => {
    const formData = await request.formData();
    const todo = await db.createTodo(formData.get("text"));

    // Every client subscribed to 'todos' receives this
    platform.publish("todos", "created", todo);

    return { success: true };
  },
};
```

### `platform.send(ws, topic, event, data, options?)`

Send a message to a single WebSocket connection. Wraps in the same `{ topic, event, data }` envelope as `publish()`. `options.seq` stamps an explicit sequence number on the envelope - the gap-fill channel a resume hook replays history through, so each replayed frame carries the seq the client keys its watermark off instead of an unmarked body. Number or bigint, validated exactly as the publish lanes' explicit authority; `false`/`null`/absent means no seq (today's frame, byte-identical); `true` throws, because this lane has no counter to draw and gap-fill replays history that is already accounted. An explicitly-seq'd send stays side-effect-free: no counter advance, no max-seen record, no resume capture. The same option rides `platform.sendWire`, filling the binary frame's seq slot and the JSON fallback identically.

Pass the WebSocket from your `open` or `message` hook as `ws`. A missing socket or a plain object without a send method raises a `TypeError`. A socket that has since closed returns `2` (DROPPED).

This is useful when you store WebSocket references (e.g. in a `Map`) and need to message specific connections from SvelteKit handlers:

```js run
// src/hooks.ws.js - store connections by user ID
const userSockets = new Map();

export function open(ws, { platform }) {
  const { userId } = ws.getUserData();
  userSockets.set(userId, ws);
}

export function close(ws, { platform }) {
  const { userId } = ws.getUserData();
  userSockets.delete(userId);
}

// Export the map so SvelteKit handlers can access it
export { userSockets };
```

```js
// src/routes/api/dm/+server.js - send to a specific user
import { userSockets } from "../../hooks.ws.js";

export async function POST({ request, platform }) {
  const { targetUserId, message } = await request.json();
  const ws = userSockets.get(targetUserId);
  if (ws) {
    platform.send(ws, "dm", "new-message", { message });
  }
  return new Response("OK");
}
```

You can also reply directly from inside `hooks.ws.js` using `platform.send()` or `ws.send()` with the envelope format:

```js run
// src/hooks.ws.js
export function message(ws, { data, platform }) {
  const msg = JSON.parse(Buffer.from(data).toString());
  // Using platform.send (recommended):
  platform.send(ws, "echo", "reply", { got: msg });
  // Or using ws.send with manual envelope:
  ws.send(
    JSON.stringify({ topic: "echo", event: "reply", data: { got: msg } }),
  );
}
```

### `platform.sendCoalesced(ws, { key, topic, event, data })`

Send a message to a single connection with **coalesce-by-key** semantics. The key may be any value, including `undefined`; at the distinct-key cap, a new key evicts the oldest pending entry. Each `(connection, key)` pair holds at most one pending message; if a newer call for the same `key` arrives before the previous frame drains to the wire, the older value is replaced in place. A send queued from inside `toJSON` joins the active flush without recursively serializing the current value; if it replaces that key, only the newer value is sent. Repeated reentrant work yields between bounded drain passes so other messages can run, and a value whose `toJSON` queues its own key again on every serialization is dropped after eight consecutive replacements and reported with a `RangeError`. Topic and event names are validated before queueing: non-string values throw `TypeError` without coercion, while quotes, backslashes, control characters and unpaired surrogates throw `Error`; either refusal leaves the pending value unchanged. Serialization waits for the flush, and while the socket is backpressured a call only records the newest value for its key until the drain sends it, so a value JSON cannot carry throws from this call when it is sent at once, as `send` would, and is dropped with [`ADAPTER-ERR-COALESCED-UNSERIALIZABLE`](docs/errors.md#adapter-err-coalesced-unserializable) when it was queued behind backpressure. Register `setOperationalEventSink` from `svelte-adapter-uws/observability` to receive the `ws.send-coalesced.unserializable` event: its attributes include `errorId`, connection `requestId`, bounded `error` details and process-local references for `key`, `topic` and `event`, without retaining the queued payload object; identifier fields use private references, while bounded error text remains application-provided. The default sink writes the same record to console; sink throws and rejections cannot interrupt draining. `createTestServer` and `vite dev` queue and drain exactly as production does; `createTestServer` runs your `drain` hook, while `vite dev` resumes the queue when the `ws` transport has written its buffer and never calls `drain`.

Use this for latest-value streams where intermediate values are noise - price ticks, cursor positions, presence state, typing indicators, scroll position. Under load, this is the difference between the client lagging by a thousand stale frames and the client always seeing the most recent value.

If you want a backpressured subscriber to keep eventually receiving the latest value (the queue-and-drain shape), `sendCoalesced` is the right primitive. If you want backpressured subscribers skipped entirely so the wire stays current for everyone else, use `platform.publish` / `platform.send` instead - those drop on backpressure (see the "Volatile / fire-and-forget delivery" section below). `sendCoalesced` is explicitly drop-the-middle, keep-the-latest; `publish` / `send` are explicitly drop-the-laggard, keep-everyone-else-current.

```js
// src/hooks.ws.js - cursor positions during a collaborative edit
export function message(ws, { data, platform }) {
  const msg = JSON.parse(Buffer.from(data).toString());
  if (msg.event === "cursor") {
    const { docId, userId } = ws.getUserData();
    // Coalesce per (connection, user) - one pending cursor frame per peer.
    // High-frequency mousemove updates collapse cleanly under backpressure.
    for (const peer of getPeersOf(docId)) {
      platform.sendCoalesced(peer, {
        key: "cursor:" + userId,
        topic: "doc:" + docId,
        event: "cursor",
        data: { userId, x: msg.data.x, y: msg.data.y },
      });
    }
  }
}
```

The [coalesced delivery guide](./docs/coalesced-delivery.md) describes the queue in detail: latest value wins without reordering, serialization waits for the flush, and pumping resumes on drain.

### `platform.relayCoalesced(topic, event, data, coalesceKey?)`

The cluster half of a coalesced topic: carries one latest value to every **other** worker of the process, which re-coalesces it onto its own subscribers of `topic` with `sendCoalesced` under the key `topic + '\0' + (coalesceKey ?? '')`. Nothing is delivered on the calling worker, so a local `sendCoalesced` loop under that key followed by one `relayCoalesced` reaches every subscriber once; a `publish` in its place would deliver twice on the calling worker. Unsequenced, like `sendCoalesced`. Without worker threads (single-process, `vite dev`, `createTestServer`) it sends nothing and returns `false`. See [coalesced topics across workers](./docs/coalesced-delivery.md#coalesced-topics-across-workers) for the example, serialization and the relay frame ceiling.

### `platform.sendTo(filter, topic, event, data)`

Pass a synchronous `filter(userData)` function that returns `true` for each connection that should receive the message. A non-function raises a `TypeError` even when no connections are open. The return value is the number of connections the message was sent to.

This is simpler than manually maintaining a `Map` of connections - no `hooks.ws.js` needed:

```js run
// src/routes/api/dm/+server.js - send to a specific user
export async function POST({ request, platform }) {
  const { targetUserId, message } = await request.json();
  const count = platform.sendTo(
    (userData) => userData.userId === targetUserId,
    "dm",
    "new-message",
    { message },
  );
  return new Response(count > 0 ? "Sent" : "User offline");
}
```

```js
// Send to all admins
platform.sendTo((userData) => userData.role === "admin", "alerts", "warning", {
  message: "Server load high",
});
```

> **Performance:** `sendTo` iterates every open connection and runs your filter function against each one. It's fine for low-frequency operations like sending a DM or notifying admins, but don't use it in a hot loop. If you're broadcasting to a known group of users, subscribe them to a shared topic and use `platform.publish()` instead - topic-based pub/sub is handled natively by uWS in C++ and doesn't touch the JS event loop.

### `platform.connections`

Number of active WebSocket connections:

```js
// src/routes/api/stats/+server.js
import { json } from "@sveltejs/kit";

export async function GET({ platform }) {
  return json({ online: platform.connections });
}
```

### `platform.subscribers(topic)`

Number of clients subscribed to a specific topic:

```js
export async function GET({ platform, params }) {
  return json({
    viewers: platform.subscribers(`page:${params.id}`),
  });
}
```

### `platform.forEachSubscriber(topic, fn)`

Where `subscribers(topic)` returns a count, `forEachSubscriber(topic, fn)` yields the sockets themselves - it invokes `fn(ws, userData)` once for every connection on this instance subscribed to `topic`. Use it when a single shared `publish` cannot express the fan-out: send each subscriber a different slice (per-viewport cursor culling), skip a back-pressured consumer, or vary the payload per recipient.

```js
// Backpressure-aware per-subscriber cursor fan-out:
platform.forEachSubscriber(`__cursor:${board}`, (ws) => {
  if (platform.bufferedAmount(ws) > maxQueued) return; // skip a slow consumer; it catches up next flush
  platform.send(ws, `__cursor:${board}`, "bulk", sliceFor(ws));
});
```

The walk is O(connections) and synchronous, and is paid only by the caller, so reserve it for the topics that genuinely need per-subscriber treatment; the zero-config `publish` path never calls it. Pair it with `platform.send` (closed-WS safe) and `platform.bufferedAmount` inside `fn`. In clustered mode each instance holds only its own connections, so the walk is per-instance - the same locality the Redis-backed cursor / presence variants rely on.

### `platform.authorizeDelivery(authorize, options?)`

Opt-in recipient policy for revoking access after a connection was admitted. Every adapter-built frame that carries application data - sends, publishes, batches (once per event), replay, resume flushes, relayed frames, requests and binary wire frames - calls `authorize(ws, { topic, event, data, binary, kind })` for each recipient, and only a literal `true` admits it. Install it once per worker during initialization: a second call throws, and deliveries made before installation were not checked.

```js
// src/hooks.ws.js
import { canReceive } from "#lib/server/access.js";
export function init({ platform }) {
  platform.authorizeDelivery((ws, { topic, kind }) => {
    if (kind === "request" && topic === null) return true;
    return canReceive(ws.getUserData().sessionId, topic); // current state, not the upgrade-time snapshot
  });
}
```

`kind` is `message`, `replay` (a replay-channel frame, shown under the topic it replays) or `request` (a server request). A `platform.requestTopic` delivery carries the addressed topic. Direct `platform.request` deliveries have a `null` topic. A binary frame names its topic with a `null` event and no `data`. A synchronous answer delivers at once; a promise holds that frame, and every later frame for the socket queues behind it in order. A refusal closes the connection with `1013` (retry-class: the client reconnects and the admission hooks decide again, so unsubscribe the connection when its access changes); a throw, a non-boolean answer or a decision slower than `timeoutMs` closes it with `1011`. Options: `maxPendingBytes` bounds what a socket may hold while decisions are pending or the transport is backpressured (default `websocket.maxBackpressure`, 1 MiB), and `timeoutMs` bounds each pending decision (default `5000`). With a policy installed, `publish` walks every local connection instead of the native topic fan-out, so it costs O(connections) per publish. Raw `ws.send` / `ws.publish` calls and bytes the transport already accepted are outside the policy. See [authorization before application delivery](./docs/native-security.md#authorization-before-application-delivery) for ordering, backpressure accounting and diagnostics.

### `platform.assertions`

Per-category counter of framework invariant violations. The adapter ships internal hard-asserts at ~30 invariant sites (envelope build, WebSocket lifecycle, subscription bookkeeping, cross-worker IPC payloads, server-initiated request entry shape, sendCoalesced state, a rejection that escapes an SSR, authenticate or admin request, which also closes that request's connection). When one fires, the counter for that category increments and a structured `[lantean/diagnostic source=svelte-adapter-uws component=runtime.assertion ...]` line is logged.

Most apps will never see a non-empty entry here. A non-zero counter indicates a regression in the framework or a third-party plugin and should be reported as a GitHub issue with the category string and accompanying log context.

```js
export async function GET({ platform }) {
  // Surface the counters in your /healthz or ops dashboard
  const assertions = {};
  for (const [category, count] of platform.assertions) {
    assertions[category] = count;
  }
  return json({ healthy: Object.keys(assertions).length === 0, assertions });
}
```

The returned `Map` is the live module-level instance - read-only, do not mutate. In test mode (`process.env.VITEST` set, or `NODE_ENV === 'test'`) the assert helper additionally throws so test runners surface the failure; in production it logs and counts but does not throw, so a violation inside a uWS callback frame cannot crash the worker.

### `platform.closedWsAborts`

Per-worker count of best-effort uWS operations that aborted because the underlying WebSocket had already closed. Bumped every time `platform.subscribe`, `platform.unsubscribe`, `platform.send`, `platform.sendCoalesced`, `platform.sendTo`, or `platform.request` is called on a `ws` whose native handle has been freed - typically because the caller `await`-ed something (auth, loader, subscribe hook) and the client closed during the wait.

These methods are _closed-WS safe_ by contract: they swallow uWS's `Invalid access of closed uWS.WebSocket` exception, return a success-shaped no-op sentinel (`null` for subscribe, `false` for unsubscribe, `2` for send, etc.), and bump this counter. Callers can fire-and-forget without a per-site try/catch.

```js
export async function GET({ platform }) {
  return json({ closedWsAborts: platform.closedWsAborts });
}
```

A non-zero value is normal under client churn (tab close, network blips, mass reconnect waves). A rapidly-growing value under steady load indicates either pathological client behaviour or that the server's async setup path is too long for its connect rate. In clustered mode, sum across workers for cluster-wide visibility.

Monotonic, per-worker, reset only on process restart.

### `platform.introspect()`

A PII-free snapshot of this worker's transport-layer health in one read: `connections`, `closedWsAborts`, the `protection` posture, `maxPayloadLength`, the scalar `pressure` signals (without `topPublishers` - topic names can embed ids), and the `assertions` counters. Counts and enums only - never a topic name, user id, or socket handle. Pure (a fresh plain object each call), so it is safe behind an auth-gated admin route or a scrape interval.

```js
export function GET({ platform }) {
  return json(platform.introspect());
  // { connections: 38, closedWsAborts: 0, protection: 'normal', maxPayloadLength: 1048576,
  //   pressure: { sampledAt: 1754289600123, active: false, reason: 'NONE', value: 0, subscriberRatio: 0, publishRate: 0, memoryMB: 128 },
  //   assertions: {} }
}
```

`svelte-realtime`'s `introspect()` composes this under a `transport` key automatically, so its admin route surfaces the dispatch snapshot and this transport snapshot from one call.

### The reserved `/__realtime/*` admin route

When your WebSocket handler exports an `admin(request)` function - `svelte-realtime`'s auth-gated observability handler is the canonical one - the adapter mounts it at the reserved `/__realtime/*` path, registered **before** the SSR catch-all so admin traffic never hits page routing. The adapter bridges the uWS request to the framework-agnostic Web `Request` -> `Response` contract the handler speaks and writes the response back; it is pure transport plumbing, so **all** authorization lives in your handler (the adapter never inspects or short-circuits the decision). A handler that throws, rejects, or returns a non-`Response` yields a generic `500` with no detail leaked. The route is a no-op unless the handler exports `admin`, so existing apps are unaffected.

The prefix is matched on the target **as sent**, while the lanes behind it read the target differently - building the `Request` resolves dot segments, and both the prerendered lookup and SvelteKit's router percent-decode before matching. Where those readings disagree the request is refused with `400` rather than rerouted:

```
GET /__realtime/../reflect          inside the prefix, resolves out of it
GET /foo/../__realtime/introspect   outside the prefix, resolves into it
GET /%5f%5frealtime/introspect      outside the prefix, decodes into it
```

Each is routed as one path and read as another, and rerouting would pick one of those readings on the caller's behalf. So while the route is mounted, an app route inside the prefix is unreachable by the encoded spellings as well as the resolved ones. That is worth knowing if the reservation is part of a security boundary: a fronting proxy's ACL written against the literal `/__realtime` sees none of these spellings, so the guarantee rests on the adapter refusing them rather than on the proxy. Without an `admin` export there is no mount and no reservation, and the prefix is an ordinary path your own routes can serve. One spelling stays inside the prefix on every reading and is passed through: an encoded separator, as in `/__realtime/..%2freflect`, reaches your `admin()` handler with the `%2F` intact. Split the pathname on `/` before decoding any segment - as `svelte-realtime`'s `admin()` does - so a decoded `..` can never walk your own routing.

Configure the prefix with `websocket.adminPath`:

```js
// vite.config.ts - inside sveltekit({ adapter: ... })
adapter({
  websocket: {
    adminPath: "/__ops", // relocate it (default '/__realtime')
    // adminPath: false    // OR disable the auto-mount entirely
  },
});
```

Set a **string** to relocate the route (defense-in-depth, or to avoid colliding with an app route), or **`false`** to disable the auto-mount entirely - for apps that mount the `admin` handler themselves through a SvelteKit `+server.js` route (with their own middleware), so there is no second adapter-owned mount point. It must be an absolute path differing from `websocket.path` and `websocket.authPath`, spelled as [every mounted path](docs/adapter-options.md) is but without escapes, with no other adapter mount at or beneath it; an invalid value fails the build. The `svelte-realtime` admin handler is mount-prefix agnostic, so the path is configured here in one place.

### `platform.pressure` and `platform.onPressure(cb)`

The adapter samples pressure on each worker once per second by default.
Use `baseReason` to tell CPU or memory pressure from high publish rates or
subscriber counts. `reason` includes the protection policy for the completed
window. For example, after a publish burst subsides, `baseReason` can be
`NONE` while `reason` stays `CAPACITY` during recovery. `onPressure` still
fires on changes to `reason`.

`protection` is the live level, just like `platform.protection`. A sample can
change that level for the next admission, so it can already be `elevated`
while `reason` still describes a window that ran at `normal`.

`inflightRequests` counts HTTP requests on this worker from dispatch until
the response ends or the client disconnects. It includes the current request
and open streams, excludes WebSocket upgrades and drops on disconnect even
if the application keeps working. It is live before the first sample and
in Vite and `createTestServer`. In middleware mode Vite counts requests
that reach its middleware. Reading the count imposes no concurrency limit.

```js
platform.pressure;
// {
//   sampledAt: 1754289600123,     // ms of the last completed sample; null before the first
//   active: false,
//   value: 0,                     // 0..1 saturation scalar (0 idle, 1 saturated)
//   subscriberRatio: 12.4,        // total subscriptions / connections, on this worker
//   publishRate: 240,             // platform.publish() calls/sec, last sample
//   memoryMB: 128,                // process.memoryUsage().rss in MB
//   reason: 'NONE',               // 'NONE' | 'PUBLISH_RATE' | 'SUBSCRIBERS' | 'MEMORY' | 'CPU_QUOTA' | 'PSI' | 'CAPACITY'
//   inflightRequests: 3,          // live HTTP requests on this worker
//   baseReason: 'NONE',           // sampled reason before the protection policy
//   protection: 'normal',         // 'normal' | 'elevated' | 'siege'
//   maxBufferedBytes: 0,          // worst per-connection outbound queue seen this tick (vs maxBackpressure)
//   backpressuredConnections: 0   // sampled connections holding a notable (>64 KB) outbound queue
// }
```

`sampledAt` is `null` until the first sample completes. Sampled numeric fields start at `0`, and `0` is a legitimate reading for all of them except `memoryMB`, so this is the one generic way to tell a measurement from the startup placeholder - branch on it before rendering a number or raising an alert, instead of inventing a per-field impossibility rule. Afterwards it carries the wall-clock time of the most recent completed sample, so `Date.now() - sampledAt` growing past the sample interval means the sampler is wedged - the same condition the `pressure_sample_timestamp_seconds` metric exists to alert on. In the Vite dev plugin and in `createTestServer` it stays `null` for the process lifetime: neither runs a sampler, so their sampled figures stay at their startup values.

`maxBufferedBytes` and `backpressuredConnections` are the outbound-queue view: `publish` fans out in C++ and drops silently past `maxBackpressure`, so these are how you SEE that shedding. The sampler reads `getBufferedAmount()` for a bounded sample of connections (up to 1024 per tick, so the cost is fixed even on a large worker); compare `maxBufferedBytes` against `maxBackpressure` (1 MB default) to gauge how close the worst consumer is to being shed, and set `closeOnBackpressureLimit` if you want a chronically wedged consumer dropped instead of shed forever.

`value` folds the worst of the threshold signals and per-connection send-pressure into one number, so `platform.pressure.value > 0.8` is a coarse load gauge when you do not need to branch on the specific `reason`. Reading `platform.pressure` is a property access - safe in hot paths, no I/O. Use it for synchronous shed decisions in request handlers:

```js run
// src/routes/api/heavy-write/+server.js
export async function POST({ platform, request }) {
  if (platform.pressure.reason === "MEMORY") {
    return new Response("Try again shortly", { status: 503 });
  }
  // ... normal write path
}
```

The per-connection component is a client-asserted report - a flow-controlled client states its own starved-send backlog when it requests a fresh window, since the server deliberately never mirrors the client's permit consumption. Each connection's report requires an active grant, is clamped to at most 1, deduplicated per tick, deducted on close, and averaged over live connections so one lying client on an N-connection worker contributes at most `1 / N` to `value`, while `reason`, `active`, and every admission posture derive from server-side counters alone. The window each flow-controlled request is granted also narrows with the worker's own readings: above a `heap_used_ratio` of 0.7 it ramps down from the full 256 requests to half at the default 0.85 MEMORY threshold and to a twentieth near the wall, and past 25 subscriptions per connection it shrinks in proportion. A worker between 0.7 and 0.85 therefore grants smaller windows while `reason` still reads `NONE` - backpressure applied before the alarm, by design. Each connection's contribution to the lease-sizing subscription mean is capped at 100 in O(1) while a heavy connection is still narrowed against its own subscription count, so one subscriber-heavy peer cannot collapse healthy peers' windows; transient kernel (`psi`/`cpuThrottle`/cgroup) or RSS read failures retain the last valid reading and mark `platform.pressure.stale = true` instead of treating failed reads as zero pressure.

`platform.onPressure(cb)` fires only on **transitions** (when `reason` changes between samples), not on every tick. Returns an unsubscribe function:

```js run
// src/hooks.ws.js - notify the connected client when pressure state changes
export function open(ws, { platform }) {
  const off = platform.onPressure(({ reason, active }) => {
    platform.send(ws, "__pressure", reason, { active });
  });
  ws.getUserData().__offPressure = off;
}

export function close(ws) {
  ws.getUserData().__offPressure?.();
}
```

**Reason precedence is fixed:** `MEMORY > PUBLISH_RATE > SUBSCRIBERS`. A worker under multiple stresses reports the most urgent one. Memory wins because the worker is approaching OOM and nothing else matters; publish rate is next because CPU saturation cascades fastest; subscriber ratio is last because heavy fan-out degrades gracefully.

**Thresholds are configurable per-deployment.** Defaults are conservative - a healthy small app should never trip them in steady state. Override via `WebSocketOptions.pressure`:

```js run
// vite.config.ts - inside sveltekit({ adapter: ... })
import adapter from "svelte-adapter-uws";

export default {
  kit: {
    adapter: adapter({
      websocket: {
        pressure: {
          memoryHeapUsedRatio: 0.9, // default 0.85
          publishRatePerSec: 50000, // default 10000 (aggregate)
          subscriberRatio: false, // disable this signal
          sampleIntervalMs: 500, // default 1000; clamped to >=100
          topicPublishRatePerSec: 10000, // default 5000 (per topic)
          topicPublishBytesPerSec: 5_000_000, // default 10485760 (10 MB/s per topic)
        },
      },
    }),
  },
};
```

Set any individual threshold to `false` to disable that signal. `sampleIntervalMs` is clamped to a minimum of 100 ms.

`memoryHeapUsedRatio` measures the used fraction of the nearest memory wall, each wall measured with the quantity it kills on and the worse reading reported: `heapUsed` against `v8.getHeapStatistics().heap_size_limit` (the ceiling allocation failure crashes into), and the resident set against the cgroup memory limit where one is discoverable (the kernel's OOM killer charges the whole resident set, never the JS heap alone - and in a container without `--max-old-space-size`, V8's default limit can exceed the cgroup's). An idle worker reads a few percent and the ratio approaches 1 as the worker approaches whichever out-of-memory death is nearest. It is deliberately not `heapUsed/heapTotal`: V8 keeps the live arena sized to current usage, so that fraction reads 60-90% full on a sleeping server and teaches readers to ignore the signal.

> **Clustering:** `platform.pressure` is per-worker. Each worker samples its own counters and reports its own snapshot. There is no aggregate "cluster pressure" - a hot worker should shed its own load without waiting for the rest of the cluster.

#### Per-topic publish-rate detection

Beyond the aggregate `publishRatePerSec` signal, the sampler also tracks **per-topic** publish rates, answers for any one topic through [`platform.pressure.publishRateFor(topic)`](./docs/adapter-options.md#per-topic-publish-rate-pressurepublishratefor), and surfaces the top 5 each tick:

```js
platform.pressure.topPublishers;
// [
//   { topic: 'cursor:room-42', messagesPerSec: 8500, bytesPerSec: 1234567 },
//   { topic: 'audit:org-1',    messagesPerSec: 1200, bytesPerSec:  234567 },
//   ...
// ]
```

When a topic crosses `topicPublishRatePerSec` or `topicPublishBytesPerSec` in a sample window, the adapter flags it as a runaway publisher. By default this prints a throttled `console.warn` (one per topic per minute). For programmatic handling, register `platform.onPublishRate(cb)` - doing so suppresses the default warning so you own the surface:

```js
platform.onPublishRate((events) => {
  for (const e of events) {
    metrics.record("runaway_publisher", {
      topic: e.topic,
      msgRate: e.messagesPerSec,
      byteRate: e.bytesPerSec,
    });
  }
});
```

`bytesPerSec` (and the `topicPublishBytesPerSec` threshold it is compared against) counts UTF-16 code units of the JSON envelope - equal to bytes for ASCII envelopes, up to 3x under the UTF-8 wire size for heavily non-ASCII payloads. That unit is deliberate: this is an advisory detection signal, and an exact byte count would add an O(length) encode to every publish. The [`egress` ceilings](#publish-egress-budget-websocketegress), which refuse rather than warn, charge real wire bytes.

The default warning never prints the raw topic. It emits a canonical
`pressure.runaway-publisher` diagnostic with a process-local keyed
`topic.ref` and length metadata, so repeated warnings can be correlated during
one worker lifetime without turning a customer/topic identifier into retained
log data. `platform.pressure.topPublishers` and the
`platform.onPublishRate()` callback remain raw application data; registering
the callback is the explicit opt-in where your own sink, retention, and
classification policy takes responsibility for those values.

The per-topic counter mutates two integer fields in place per `platform.publish()` call and reuses the entry created on that topic's first publish. Set `topicPublishRatePerSec: false` and `topicPublishBytesPerSec: false` to disable per-topic tracking entirely if you do not want it.

### `platform.topic(name)` - scoped helper

Reduces repetition when publishing multiple events to the same topic:

```js
// src/routes/todos/+page.server.js
export const actions = {
  create: async ({ request, platform }) => {
    const todos = platform.topic("todos");
    const todo = await db.create(await request.formData());
    todos.created(todo); // shorthand for platform.publish('todos', 'created', todo)
  },

  update: async ({ request, platform }) => {
    const todos = platform.topic("todos");
    const todo = await db.update(await request.formData());
    todos.updated(todo);
  },

  delete: async ({ request, platform }) => {
    const todos = platform.topic("todos");
    const id = (await request.formData()).get("id");
    await db.delete(id);
    todos.deleted({ id });
  },
};
```

The topic helper also has counter methods:

```js
const online = platform.topic("online-users");
online.set(42); // -> { event: 'set', data: 42 }
online.increment(); // -> { event: 'increment', data: 1 }
online.increment(5); // -> { event: 'increment', data: 5 }
online.decrement(); // -> { event: 'decrement', data: 1 }
```

Every scoped method accepts the same publish options as its final argument. In a multi-worker runtime, for example, use `todos.created(todo, { seq: false })` for a volatile event or `todos.created(todo, { seq, relay: false })` when an external ordered source owns both the sequence and fan-out and your code performs that fan-out (when `todos` comes from a wrapper that performs the fan-out, pass `{ seq }` and leave `relay` to it; see its documentation). Counter spellings take options after the amount: `online.increment(1, { seq: false })`.

### `platform.batch(messages)`

Pass an array of messages, even for one message. Each entry must have string `topic` and `event` fields. A missing entry or a non-string topic or event raises a `TypeError` naming its index before the first publish. Name character checks and payload serialization still run per publish. An empty array returns `[]`.

```js
platform.batch([
  { topic: "todos", event: "created", data: todo },
  { topic: `user:${userId}`, event: "activity", data: { action: "create" } },
  { topic: "stats", event: "increment", data: { key: "todos_created" } },
]);
```

Each entry is published with `platform.publish()`. Cross-worker relay is batched automatically, so this is more efficient than three separate `publish()` calls from a relay overhead perspective.

Each entry may also carry `options`, forwarded unchanged to `platform.publish`. Multi-worker callers must make the sequence choice per entry, for example `{ options: { seq: false } }` for volatile events or `{ options: { seq, relay: false } }` under an external ordered fan-out that your code performs (`{ options: { seq } }` when calling a fan-out wrapper's `batch`). The whole list is authority-validated before its first event is delivered.

### `platform.request(ws, event, data, options?)`

Send a request to one connection and await its reply. Use this for server-driven confirmations, capability challenges, or any flow where the server needs an answer from a specific client.

```js
// In a hook on the server
const reply = await platform.request(
  ws,
  "confirm-action",
  { op: "delete" },
  {
    timeoutMs: 5000,
  },
);
if (reply.confirmed) {
  await actuallyDelete();
}
```

The framework picks a fresh `ref`, sends `{type:'request', ref, event, data}`, and the returned Promise resolves with whatever the client's `onRequest` handler returned. Rejects with `Error('request timed out')` after `timeoutMs` (default `5000`) and with `Error('connection closed')` if the WebSocket closes before a reply arrives - the closed rejection appends whether the frame was never sent (safe to retry after reconnect) or was handed to the transport unanswered (retry only idempotently).

The client side opts in by registering a single handler. Module-level `onRequest()` follows an explicit `connect()` after `close()` until its returned cleanup function is called or a newer handler replaces it:

```js
import { onRequest } from "svelte-adapter-uws/client";

onRequest(async (event, data) => {
  if (event === "confirm-action") {
    return { confirmed: confirm(`Are you sure? (${data.op})`) };
  }
  throw new Error("unknown event: " + event);
});
```

Throw or reject from the handler to send an error reply; the server's awaiting Promise rejects with the same message. With no handler installed, request frames are dropped silently and the server times out.

### `platform.publishBatched(messages, options?)`

Publish a list of events in `{type:'batch', events:[...]}` WebSocket
frames when the local subscriber shape permits it.
The method returns `void`. Each message has `topic`, `event`, optional
`data`, optional `coalesceKey`, and per-message `options.relay`, `options.seq`, `options.epoch` and `options.jitterMs`;
call-level `options.compress` opts the resulting frames into compression.

```js
platform.publishBatched([
  { topic: 'org:42:items', event: 'updated', data: a },
  { topic: 'org:42:items', event: 'updated', data: b },
  { topic: 'org:42:audit', event: 'created', data: c, options: { seq: false } }
], { compress: false });
```

Each subscriber receives only events for topics it holds, in surviving call
order; a subscriber with no overlap receives nothing. The fast path is used
when every interested local subscriber advertised the `batch` capability
and every interested subscriber sees the same event slice (a single topic
always has one slice). Otherwise that worker safely falls back to individual
event envelopes. The bundled client advertises `batch` automatically and
dispatches each contained event through the ordinary per-topic store path.

**Cross-worker contract.** The relay mirrors the origin's own path
selection. When the origin takes the fast path, it sends one
`publish-batched` IPC frame carrying the complete relay-eligible event
list, and every receiving worker reruns capability and subscriber-slice
detection against its own sockets - so a peer may emit local batch
frames or fall back locally. When the origin itself falls back (a
subscriber without the `batch` capability, or interested subscribers
seeing different event slices), each surviving event relays
individually and peers deliver individual event envelopes. An event
with `{ relay: false }` is kept in origin-local delivery and omitted
from the cross-worker list either way.

**Coalescing, order, and sequence.** Events sharing a string `coalesceKey`
collapse before framing; only the latest survives at its latest occurrence,
while unkeyed events never collapse. Each survivor is independently stamped
like `publish()`. `{ seq: false }` omits the stamp; a positive integer stamps
that exact externally authoritative value. In a multi-worker runtime every
survivor must use `seq:false` or an authoritative number with `relay:false`;
the entire surviving batch is validated before any counter or delivery can
occur. `sendCoalesced` remains a separate per-connection queue and produces
separate frames.

**Frame and compression budget.** The server splits batches between events
when the encoded UTF-8 envelope would exceed 1 MiB after any shared fields
are hoisted. An event that cannot fit the wrapper is sent individually.
Keep each event within the receiver's limit. The relay limit still applies
to the whole inter-worker message. Compression defaults to false. `{ compress: true }` applies consistently to the shared-frame fast
path and every individual-frame fallback when WebSocket compression is
configured.

Do not confuse this with `platform.batch(messages)`: that method is a
`publish()` loop, returns one boolean per message, and always produces
individual event frames. Use `publishBatched()` for wire batching.

**Guarantee:** The complete relay-eligible batch crosses workers as one IPC
message, and each receiver independently chooses its local batch or fallback
delivery shape without relaying `relay:false` events.

**Requires:** Clustered ordered events use `seq:false`, or an externally
authoritative positive sequence with `relay:false` on the fan-out's local delivery (through a wrapper that performs the fan-out, pass the seq without `relay`);
every interested socket must advertise `batch` and share the same event slice
for the shared-frame fast path.

**In the adapter repository**, run `npm exec vitest -- run test/publish-batched.test.js test/relay-ring.test.js test/sim-multiworker.test.js test/api-docs-contract.test.js`;
the last suite checks the documented relay contract across two bridged test servers.

#### Performance evidence

**Measured:** On the 2026-08-02 local sample, the 50-event/500-subscriber
single-topic shape delivered 1.861M events/s batched versus 323.8K/s through a
`publish()` loop (5.75x). The five-event overlapping-topic shape delivered
1.386M/s versus 680.7K/s (2.04x). The three-event disjoint-topic shape differed
by 0.16%, inside the run-to-run spread.

**Conditions:** Five alternating rounds on a development worktree,
Node 24.13.1, Windows 10.0.26200, AMD Ryzen 9 9950X3D. These are synthetic local
subscribers; mixed views and disjoint topics exercise the fallback and do not
promise the shared-frame gain.

**In the adapter repository**, run `node bench/27-publish-batched-ab.mjs`; command ownership,
output fields, and interpretation limits are in the repository-only
[benchmark index](https://github.com/lanteanio/svelte-adapter-uws/blob/dev/bench/README.md#complete-profile-catalog).

### `platform.requestTopic(topic, event, data, options?)`

Broadcast-with-reply: the request/reply analog of `publish`. Sends a request to **every** connection subscribed to `topic` on this instance and resolves with one result per subscriber.

```js
const results = await platform.requestTopic(
  "room:42",
  "ping",
  { at: Date.now() },
  { timeoutMs: 1000 },
);
// [{ ok: true, reply }, { ok: false, error: 'request timed out' }, ...]
const live = results.filter((r) => r.ok).map((r) => r.reply);
```

**Partial success** is the contract: a subscriber that times out, errors, or whose socket closed lands in the array as `{ ok: false, error }` and never fails the whole call. `timeoutMs` (default 5000) bounds each request; since they run concurrently it is effectively the whole-fan-out budget. Walks this worker's subscriber set - a topic whose subscribers span a cluster is handled per-instance (cross-instance broadcast is the extensions layer's job). `svelte-realtime`'s `live.push({ topic })` / `live.notify({ topic })` aggregate this.

### `platform.grantPublish(ws, topic)` / `revokePublish(ws)` / `publishGrant(ws)` - client-driven relay (the game lane)

By default only your server code publishes to a topic. The **game lane** lets an authorized client publish to the one room it was granted, with the server stamping the ordering seq and fanning out to the room - the wire for a real-time session where every participant emits input (a game, a shared simulation) rather than one server-side author. It is the publish dual of [wire-subscribe authorization](#wire-subscribe-authorization).

`platform.grantPublish(ws, topic)` binds a connection to publish to exactly one `topic` - typically at join, right after your guard authorizes the connection for the room. `revokePublish(ws)` clears it (session end); `publishGrant(ws)` returns the bound topic or `null`.

```js run
// In your join RPC / subscribe gate, once the connection is authorized:
export function subscribe(ws, topic, { platform }) {
  platform.grantPublish(ws, topic); // the client may now publish to this room
}
```

A granted client sends `{ type: 'game', event, data, id? }` - **no topic**: the server derives it from the grant, so a client can never publish to a room it did not join, nor spoof another room. The server stamps a monotonic per-room `seq` and fans the frame out to the room's other subscribers as an ordinary event envelope `{ topic, event, data, seq, id? }`, with the **sender excluded** (it already holds its own input and predicts locally) and the client-chosen `id` echoed so a receiver can reconcile it against its prediction. A frame whose present `id` is not a finite number or a string is answered `{ type: 'game-denied', reason: 'INVALID' }` (with no `id` echoed) before the grant is read; an ungranted frame with an absent or valid `id` is answered `{ type: 'game-denied', reason: 'FORBIDDEN' }`; a granted-but-malformed frame (an `event` that is not a string, or not a valid name: empty, over 256 UTF-16 code units, or containing a quote, backslash, control character or unpaired surrogate) is answered `reason: 'INVALID'`. This relay needs no capability token (PROTOCOL.md section 3.10).

`platform.publishGame(senderWs, topic, event, data, id?)` is the same relay from server code: it stamps the room seq and fans out excluding `senderWs` (pass `null` to include everyone - e.g. a server-authored or bot frame), returning `{ seq, delivered }`. On the `svelte-realtime` client the game lane is consumed by the smoothed-entity command channel. A client on a hot input path can run the lane over the compact `0x03` binary transport instead of JSON (ingress kind `game:1`, PROTOCOL.md section 6.6) - same semantics, opt-in, transparent.

The built-in game lane is deliberately **single-home** because both its room sequencer and its sender-excluding subscriber walk live on the socket-owning worker. It remains valid in a clustered process with exactly one I/O worker (the remaining workers may be compute workers). With more than one I/O worker, `grantPublish` and `publishGame` throw a configuration error and client game frames are denied as `FORBIDDEN`; the adapter never reports success after delivering to only one worker. Configure `websocket.workers.compute` so one I/O worker owns every socket, or route the lane through an external authoritative room sequencer before granting it.

**Guarantee:** The built-in game lane either uses one socket-owning I/O home or
fails closed; it does not claim cluster-wide fan-out from a local subscriber
walk.

**Requires:** Keep exactly one I/O worker, and call the game lane from that
worker: a compute worker owns no sockets, so `grantPublish` and `publishGame`
refuse to run there rather than sequence rooms nobody receives. Alternatively
put an external authoritative room sequencer and fan-out ahead of this
primitive.

**In the adapter repository**, run `npm exec vitest -- run test/game-cluster-policy.test.js test/game-cluster-policy-real.test.js`;
the second suite boots the refused multi-home and the allowed single-home topologies.

### Clocks, ordering and randomness

Use `platform.now()` for timestamps in Unix milliseconds. The production
worker refreshes this value about once a second, so several events can share
a timestamp.

For elapsed time, take two `platform.monotonic()` readings on the same worker
and subtract the first from the second. The difference is in milliseconds
and stays independent of wall-clock adjustments. Each worker sets its own
time origin when it loads.

Call `platform.hlc()` when an event needs an ordering stamp. It returns
`{ wall, logical, nodeId }`. The hybrid logical clock keeps `wall` in Unix
milliseconds. If the clock stalls or moves backward, `wall` holds its previous
value and `logical` increments. When `wall` advances, `logical` resets to zero.
Order local events by `wall` then `logical`. When merging workers, use
`nodeId` as a final tie-breaker. This short worker identifier is stable for
the lifetime of the clock. The stamp alone cannot establish causality
between workers.

`platform.random` provides four methods. `float()` returns a number in
`[0, 1)` and `u32()` returns an unsigned 32-bit integer. Both use
`Math.random()` in production. `uuid()` returns a version 4 UUID string and
`bytes(n)` returns a `Uint8Array` containing `n` random bytes. The production
runtime uses Node's crypto module for these last two methods. A test harness
can supply a controlled clock and seeded random source for reproducible runs.

### `platform.requestId`

A correlation id you can thread through structured logs to follow a single request across server hooks, load functions, and downstream services.

For HTTP requests, a fresh UUID is generated per request. For WebSocket connections the id is stamped once at upgrade and reused for every hook on that connection (`open`, `subscribe`, `message`, `drain`, `close`). In both cases an inbound `X-Request-ID` header overrides the generated value when present, so callers, gateways, and tracing collectors can supply their own id and have it follow the request through your code.

```js
// src/routes/api/orders/+server.js
export async function POST({ platform, request }) {
  const log = logger.child({ requestId: platform.requestId });
  log.info("order request received");

  const order = await db.create(await request.json());
  platform.publish("orders", "created", order);

  log.info({ orderId: order.id }, "order published");
  return json({ ok: true, requestId: platform.requestId });
}
```

```js
// hooks.ws.js - the same id flows through every WS hook on a connection
export function open(ws, { platform }) {
  logger.info({ requestId: platform.requestId }, "ws open");
}

export function close(ws, { platform, code }) {
  logger.info({ requestId: platform.requestId, code }, "ws close");
}
```

The header value is sanitized before being used: only printable ASCII (no whitespace, no control chars) up to 128 chars is honoured. Anything else is ignored and a fresh UUID is generated instead, so the id is always safe to interpolate into log lines.

Application responses do not receive `X-Request-ID` automatically - emitting it back is normally an app-layer choice. The adapter does echo the resolved id on the `500` responses it owns (SSR failures, authentication endpoint failures, and WebSocket upgrade-hook failures), so an operator can join an otherwise opaque failure to the correlated server diagnostic. Set it explicitly on successful or application-owned responses if you want callers to see it:

<!-- doc-code: fragment reason="return-statement excerpt from a request handler body" -->
```js
return new Response(body, {
  headers: { "x-request-id": platform.requestId },
});
```

> **Dev-mode note:** in `vite dev`, the dev server generates a fresh UUID per request but does not honour `X-Request-ID` for HTTP traffic (SvelteKit's `emulate.platform()` runs without access to request headers). Production reads the header. Dev-mode WebSocket connections honour the header normally.

### Distributed tracing with `platform.trace`

Tracing is opt-in. Point the top-level adapter option at a server module whose
default or named `tracing` export implements `startSpan(name, options)`:

```js
// Adapter call in vite.config.ts
adapter({
  websocket: true,
  tracing: "./src/lib/server/tracing.js",
});
```

```js
// src/lib/server/tracing.js - OpenTelemetry API adapter
import {
  ROOT_CONTEXT,
  propagation,
  trace,
  SpanKind,
} from "@opentelemetry/api";

const tracer = trace.getTracer("svelte-adapter-uws");
const kinds = {
  server: SpanKind.SERVER,
  consumer: SpanKind.CONSUMER,
  producer: SpanKind.PRODUCER,
  internal: SpanKind.INTERNAL,
};

export const tracing = {
  startSpan(name, { kind, parent, attributes }) {
    const parentContext = parent
      ? propagation.extract(ROOT_CONTEXT, parent)
      : ROOT_CONTEXT;
    return tracer.startSpan(
      name,
      { kind: kinds[kind], attributes },
      parentContext,
    );
  },
};
```

The provider owns SDK/exporter setup. The adapter bundles this module into the
server output. A configured module whose selected export does not implement
`startSpan` fails generated-server startup instead of silently disabling
tracing. The adapter validates W3C `traceparent` and `tracestate` at ingress, and
creates spans for native SSR/static/admin, WebSocket admission/upgrade/message,
and authentication work. It recognizes an OpenTelemetry `Span` directly, or
another object exposing the small `TraceSpan` shape from
`svelte-adapter-uws/observability`.

Inside SvelteKit and WebSocket handlers, `platform.traceContext` is the
validated context for the active operation. `platform.trace.run()` creates a
child operation, `withContext()` restores a received carrier without creating
a span, and `inject()` writes the active context to an outbound `Headers` or
plain object:

```js
const headers = new Headers({ "content-type": "application/json" });
platform.trace.inject(headers);
await fetch(workerUrl, { method: "POST", headers, body });
```

Use `platform.trace.withContext(null, fn)` for carrier-less background work.
It clears inherited context, including the connection fallback, for the callback
and its async descendants. A valid context activates that parent instead.
The caller's context is restored after return, throw, or rejection. This boundary
also works without a provider and in development and testing. Inside it,
`current()` and `platform.traceContext` return null until a new context or span is
activated, and `run()` starts a root operation. Providers must treat a null parent
as a root, as the OpenTelemetry example above does.

The universal observability entry also exports pure
`normalizeTraceContext()`, `extractTraceContext()`, and
`injectTraceContext()` helpers. Invalid or forbidden W3C values are ignored.
When `tracing` is omitted, no provider spans are created and native hot paths
take their direct no-tracer branch.

### Volatile / fire-and-forget delivery

`platform.publish`, `platform.send`, and `platform.publishBatched` are **all volatile under backpressure**. When a specific subscriber's outbound buffer is over `maxBackpressure` (default 1 MB, configurable in `websocket.maxBackpressure`), uWS skips that subscriber for that frame while continuing to deliver to every non-backpressured subscriber. The skip is silent, per-subscriber, and does not queue for retry. There is no separate `volatile: true` flag because the volatile semantic is the default.

This is the right behavior for transient state where stale values are worse than dropped ones - cursor positions, typing indicators, presence pings, telemetry pulses, draft auto-saves. Slow / disconnected / backgrounded subscribers fall behind silently while everyone else stays current.

```js
// Cursor broadcast: every reader gets the latest position they can keep up
// with; lagging readers silently lose intermediate values, no queue grows.
platform.publish(
  `doc:${docId}:cursors`,
  "move",
  { userId, x, y },
  { seq: false },
);
```

Pair with `{ seq: false }` to opt out of seq stamping for these high-cardinality, replay-uninteresting topics. The seq counter map is per-topic and grows with cardinality, so opting out keeps memory bounded for unbounded-cardinality topic spaces like `cursor:${userId}` or `presence:${sessionId}`.

For the **drop-the-middle, keep-the-latest** shape on a single connection (the value still arrives, just collapsed across intermediate frames), use `platform.sendCoalesced(ws, ...)` instead. That path queues per `(connection, key)` and drains on the next uWS `drain` event rather than dropping. Quick comparison:

| Primitive                                      | Behavior under backpressure                                           |
| ---------------------------------------------- | --------------------------------------------------------------------- |
| `platform.publish` / `send` / `publishBatched` | Skip the backpressured subscriber, deliver to others. No retry.       |
| `platform.sendCoalesced(ws, { key, ... })`     | Queue per `(ws, key)`, latest value wins, drain on next `onWritable`. |

To tune how aggressively backpressured subscribers get skipped, lower `maxBackpressure` in `websocket` options (the smaller the buffer, the sooner uWS starts skipping). The 1 MB default favors keeping the connection alive over shedding load; drop to 64 KB or 256 KB if your workload prefers shedding faster.

For visibility into whether subscribers are actually being skipped at scale, watch `platform.pressure.publishRate` and `platform.pressure.topPublishers` - a topic publishing far above its consumer rate is the canonical signature of a backpressure-shedding workload.

---

## Client store API

Import from `svelte-adapter-uws/client`. Everything auto-connects - you don't need to call `connect()` first. A library that must detect a client capability reads the frozen `features` record through a namespace import, so an older client reads as undefined instead of failing to link: `import * as adapterClient from 'svelte-adapter-uws/client'` and then `adapterClient.features?.sourceGap === true`. Flags are only added, with the behaviour they name, and never removed or set false within a major version.

### `on(topic)` - subscribe to a topic

The main function most users need. Returns a Svelte readable store that updates whenever a message is published to the topic.

> **Important:** The store starts as `null` (no message received yet). Always use `{#if $store}` before accessing properties, or you'll get "Cannot read properties of null".

```svelte
<script>
  import { on } from 'svelte-adapter-uws/client';

  // Full event envelope: { topic, event, data }
  const todos = on('todos');
</script>

<!-- ALWAYS guard with {#if} - $todos is null until the first message arrives -->
{#if $todos}
  <p>{$todos.event}: {JSON.stringify($todos.data)}</p>
{/if}

<!-- WRONG - will crash with "Cannot read properties of null" -->
<!-- <p>{$todos.event}</p> -->
```

### `on(topic, event)` - subscribe to a specific event

Filters to a single event name and wraps the payload in `{ data }` (plus `sourceGap: true` on a complete [external-source gap notice](docs/source-gaps.md), as on the event `on(topic)` delivers):

```svelte
<script>
  import { on } from 'svelte-adapter-uws/client';

  // Only 'created' events, wrapped in { data }
  const newTodo = on('todos', 'created');
</script>

{#if $newTodo}
  <p>New todo: {$newTodo.data.text}</p>
{/if}
```

### `.scan(initial, reducer)` - accumulate state

Like `Array.reduce` but reactive. Each new event feeds through the reducer:

```svelte
<script>
  import { on } from 'svelte-adapter-uws/client';

  const todos = on('todos').scan([], (list, { event, data }) => {
    if (event === 'created') return [...list, data];
    if (event === 'updated') return list.map(t => t.id === data.id ? data : t);
    if (event === 'deleted') return list.filter(t => t.id !== data.id);
    return list;
  });
</script>

{#each $todos as todo (todo.id)}
  <p>{todo.text}</p>
{/each}
```

### `onDerived(topicFn, store)` - reactive topic subscription

Subscribes to a topic derived from a reactive value. When the source store changes, the old topic is released and the new one is subscribed automatically.

```svelte
<script>
  import { page } from '$app/stores';
  import { onDerived } from 'svelte-adapter-uws/client';
  import { derived } from 'svelte/store';

  // Subscribe to a different topic based on the current route
  const roomId = derived(page, ($page) => $page.params.id);
  const messages = onDerived((id) => `room:${id}`, roomId);
</script>

{#if $messages}
  <p>{$messages.event}: {JSON.stringify($messages.data)}</p>
{/if}
```

Without `onDerived`, you'd need to manually watch the source store and call `connect().subscribe()` / `connect().unsubscribe()` yourself when it changes. `onDerived` handles the full lifecycle: subscribes when the first Svelte subscriber arrives, switches topics when the source changes, and unsubscribes from the server when the last Svelte subscriber leaves.

### `crud(topic, initial?, options?)` - live CRUD list

Subscribes to a topic and handles `created`, `updated`, and `deleted` events automatically:

```svelte
<script>
  import { crud } from 'svelte-adapter-uws/client';

  let { data } = $props(); // from +page.server.js load()

  // $todos auto-updates when server publishes created/updated/deleted
  const todos = crud('todos', data.todos);
</script>

{#each $todos as todo (todo.id)}
  <p>{todo.text}</p>
{/each}
```

Options:

- `key` - property to match items by (default: `'id'`; when `maxAge` is set, items whose key is missing or not a string or number, including `initial` items, are skipped)
- `prepend` - add new items to the beginning instead of end (default: `false`)
- `maxAge` - auto-remove entries that haven't been created/updated within this many milliseconds (see [maxAge](#maxage---client-side-entry-expiry) below)

```js
// Notifications, newest first
const notifications = crud("notifications", [], { prepend: true });

// Items keyed by 'slug' instead of 'id'
const posts = crud("posts", data.posts, { key: "slug" });
```

Pair with `platform.topic()` on the server:

```js
// Server: +page.server.js
export const actions = {
  create: async ({ request, platform }) => {
    const todo = await db.create(await request.formData());
    platform.topic("todos").created(todo); // client sees 'created'
  },
  update: async ({ request, platform }) => {
    const todo = await db.update(await request.formData());
    platform.topic("todos").updated(todo); // client sees 'updated'
  },
  delete: async ({ request, platform }) => {
    await db.delete((await request.formData()).get("id"));
    platform.topic("todos").deleted({ id }); // client sees 'deleted'
  },
};
```

### `lookup(topic, initial?, options?)` - live keyed object

Like `crud()` but returns a `Record<string, T>` instead of an array. Better for dashboards and fast lookups:

```svelte
<script>
  import { lookup } from 'svelte-adapter-uws/client';

  let { data } = $props();
  const users = lookup('users', data.users);
</script>

{#if $users[selectedId]}
  <UserCard user={$users[selectedId]} />
{/if}
```

Options:

- `key` - property to match items by (default: `'id'`; items whose key is missing or not a string or number, including `initial` items, are skipped)
- `maxAge` - auto-remove entries that haven't been created/updated within this many milliseconds (see [maxAge](#maxage---client-side-entry-expiry) below)

### `maxAge` - client-side entry expiry

Both `crud()` and `lookup()` accept a `maxAge` option (in milliseconds). When set, entries that haven't received a `created` or `updated` event within that window are automatically removed from the store. Explicit `deleted` events still remove entries immediately.

This is useful for state backed by an external store with TTL (e.g. Redis). If the server fails to broadcast a removal event (mass disconnects, crashes, Redis TTL expiry without keyspace notifications), clients clean up on their own:

```js
// Presence entries expire after 90s without a refresh
const users = lookup("__presence:board", data.users, {
  key: "key",
  maxAge: 90_000,
});

// Sensor readings expire after 30s without an update
const sensors = lookup("sensors", [], { key: "id", maxAge: 30_000 });

// Same option works on crud()
const items = crud("items", data.items, { maxAge: 60_000 });
```

The sweep runs at `maxAge / 2` intervals (minimum 1 second). The timer is cleaned up automatically when the last subscriber unsubscribes.

### `latest(topic, max?, initial?)` - ring buffer

Keeps the last N events. Perfect for chat, activity feeds, notifications:

```svelte
<script>
  import { latest } from 'svelte-adapter-uws/client';

  // Keep the last 100 chat messages
  const messages = latest('chat', 100);
</script>

{#each $messages as msg}
  <p><b>{msg.event}:</b> {msg.data.text}</p>
{/each}
```

### `count(topic, initial?)` - live counter

Handles `set`, `increment`, and `decrement` events:

```svelte
<script>
  import { count } from 'svelte-adapter-uws/client';

  const online = count('online-users');
</script>

<p>{$online} users online</p>
```

Server (from any hook or handler that has `platform`):

<!-- doc-code: ambient names="platform" -->
```js
// In hooks.ws.js - track connected users:
export function open(ws, { platform }) {
  platform.topic("online-users").increment();
}
export function close(ws, { platform }) {
  platform.topic("online-users").decrement();
}

// Or from a SvelteKit handler:
platform.topic("online-users").set(42);
```

> **Heads up:** The increment/decrement pattern above has a subtle race condition - a newly connected client won't see the current count because its `subscribe` message hasn't been processed yet when `open` fires. See [Seeding initial state](#seeding-initial-state) for the fix.

### `once(topic, event?, options?)` - wait for one event

Returns a promise that resolves with the first matching event and then unsubscribes. A pending `once()` follows an explicit `connect()` after `close()` until it resolves or times out:

<!-- doc-code: no-run reason="external-service: awaits events from a live adapter server" -->
```js
import { once } from "svelte-adapter-uws/client";

// Wait for any event on the 'jobs' topic
const anyEvent = await once("jobs");

// Wait for a specific event
const completed = await once("jobs", "completed");

// With a timeout (rejects if no event within 5 seconds)
const completedInTime = await once("jobs", "completed", { timeout: 5000 });

// Timeout without event filter
const anyEventInTime = await once("jobs", { timeout: 5000 });
```

### `status` - connection status

Readable store with the current connection state. Five states drive distinct UI affordances:

- `'connecting'` - establishing a connection (initial attempt or retry)
- `'open'` - connected, live data is flowing
- `'suspended'` - WS is technically open but the tab is in the background; server may close idle backgrounded sockets, so live data is best-effort
- `'disconnected'` - lost connection, will retry automatically
- `'failed'` - terminal: auth denied, max retries exhausted, or `close()` called

```svelte
<script>
  import { status } from 'svelte-adapter-uws/client';
</script>

{#if $status === 'open'}
  <span class="badge green">Live</span>
{:else if $status === 'suspended'}
  <span class="badge muted">Paused (tab in background)</span>
{:else if $status === 'connecting'}
  <span class="badge yellow">Connecting...</span>
{:else if $status === 'disconnected'}
  <span class="badge orange">Reconnecting...</span>
{:else}
  <span class="badge red">Connection failed</span>
{/if}
```

The `'suspended'` overlay flips back to `'open'` automatically when the tab returns to the foreground (assuming the WebSocket survived the hide period; if it did not, the state machine drives `'connecting'` -> `'open'` via the normal reconnect path).

### `failure` - cause of the most recent disconnect

Sibling Readable to `status`. Use the stable `class`, `kind`, `code`, and
`status` fields to select an application-owned message key. Do not render
`diagnosticReason` directly: it can contain HTTP status text, browser
WebSocket close text, or a library fallback, and is neither stable nor
localized. The store stays at `null` while connected, is set when the
connection drops, and is cleared on the next successful `'open'`.

The value is a discriminated union by `kind`:

```ts
type Failure =
  | {
      kind: "ws-close";
      class: "TERMINAL" | "EXHAUSTED" | "THROTTLE" | "RETRY" | "DRAIN";
      code: number;
      diagnosticReason: string;
      reason: string;
    }
  | {
      kind: "auth-preflight";
      class: "AUTH" | "THROTTLE";
      status: number;
      diagnosticReason: string;
      reason: string;
    };
```

`reason` is a deprecated compatibility alias and is always byte-identical to
`diagnosticReason`; new code should use the explicit name only for telemetry,
support details, or debugging. Six `class` values let consumers select
localized UI without parsing either diagnostic string:

- `'TERMINAL'` - server permanently rejected the client (close codes 1008 / 4401 / 4403). The retry loop is stopped; the user must re-authenticate or refresh. A server revokes a connection with `ws.end(4403, token)`, the reason being exactly one token (`session_revoked`, `user_banned`, `tenant_suspended`, `replaced` or `policy`) and no free text; the client then also sets the `revoked` store to `{ code: 4403, reason }`, an unknown token included as sent.
- `'EXHAUSTED'` - consecutive retries reached `maxReconnectAttempts` (the count restarts when a connection opens or the page becomes visible or online again); surface a manual-retry button. Throttling increases the delay without spending extra attempts. Each auth preflight and WebSocket opening has a 15-second timeout; there is no overall reconnection deadline, and the default infinite retry budget can keep retrying.
- `'THROTTLE'` - server signalled rate-limiting (close code 4429). Reconnect is still scheduled, jumped ahead in the backoff curve.
- `'RETRY'` - normal transient drop (1006 abnormal closure, network blip, server restart). Reconnect is in progress; usually paired with the `'disconnected'` status.
- `'AUTH'` - the auth preflight (`{ auth: true }`) failed before the WebSocket was opened. 4xx is terminal; 5xx and network errors retry. The HTTP status code is in `status`, not `code`. A `429` from the preflight is reported as `'THROTTLE'` instead: clients behind one address share its budget, so it is retried on the backoff curve and never sooner than its `Retry-After`.
- `'DRAIN'` - the server asked this client to reconnect during a drain or restart. Reconnect uses the server's dispersed schedule.

`failure === null` while `status === 'failed'` is the deliberately-ended state - the user called `close()`, not a transport-level failure.

```svelte
<script>
  import { status, failure } from 'svelte-adapter-uws/client';
</script>

{#if $failure?.class === 'TERMINAL'}
  <p class="error">Session expired. <a href="/login">Sign in again</a></p>
{:else if $failure?.class === 'EXHAUSTED'}
  <p class="error">Connection lost. <button onclick={() => location.reload()}>Reload</button></p>
{:else if $failure?.class === 'THROTTLE'}
  <p class="warn">Server is busy. Retrying shortly...</p>
{:else if $failure?.class === 'AUTH'}
  <p class="error">Could not authenticate (HTTP {$failure.status}). <a href="/login">Sign in</a></p>
{:else if $status === 'disconnected'}
  <span>Reconnecting...</span>
{/if}
```

### `ready()` - wait for connection

Returns a promise that resolves when the WebSocket connection is open:

```js run
import { ready } from "svelte-adapter-uws/client";

await ready();
// connection is now open, safe to send messages
```

In SSR (no browser WebSocket and no explicit `url`), `ready()` resolves immediately and is a no-op. In native app environments where `window` doesn't exist but you passed a `url` to `connect()`, `ready()` correctly waits for the connection to open.

`ready()` rejects if the connection is permanently closed before it opens. This happens when the server sends a terminal close code (1008/4401/4403), retries are exhausted, or `close()` is called explicitly. If you call `ready()` in a context where permanent closure is possible, add a `.catch()` handler or use `try/await/catch`.

### `connect(options?)` - power-user API

Most users don't need this - `on()` and `status` auto-connect on first use. After `close()`, accessors stay inert until an explicit `connect()` creates a replacement. A connection that ended for good on its own - a server refusal or revocation (1008, 4401, 4403), a rejected auth preflight, exhausted retries - is different: `connect()` returns that same failed connection, because components call `connect()` to reach the shared one and replacing a refused connection there would turn the refusal into a reconnect loop. Once the user has signed in again, call `close()` and then `connect()` with the same options; the fresh connection starts with `revoked` at `null`. Existing global topic/diagnostic stores, derived helpers, ingress handles, the module-level `onRequest()` handler and pending `once()` calls follow that replacement; stores obtained from the closed connection object stay bound to it. Use `connect()` when you need `close()`, `send()`, or custom options. The connection's `maxPayloadLength` and `serverCaps` read the inbound limit and capability tokens the server's `welcome` advertised for the current connection, `null` before a `welcome` and after a disconnect; the limit is advisory and does not raise the client's own 1 MiB inbound guard. `close({ leave: true })` tells the server the user left on purpose (close code 4410, `ctx.leave` in the close hook), so presence drops the user at once instead of holding them for its `grace` window; during reconnect backoff there is no socket to carry it, the server already saw a drop, and close() only stops the reconnect. `send(data)` reports local admission to the current open socket, not server receipt or processing. Serialization and transport exceptions propagate. A self-initiated socket close reports `disconnected` before its closing handshake finishes. Use `ws.simulateOffline()` and `ws.resumeOnline()` for temporary offline simulation. Pause cancels socket/auth attempts and suppresses retries and browser reconnect triggers while preserving subscriptions, listeners, queued messages and the retry budget. Resume uses the configured URL and a fresh auth preflight, then restores subscriptions and queued sends. Both methods are idempotent and inert during SSR without a URL; permanent close, server refusal and exhausted retries remain terminal. `connect().sendSerialized(text): boolean` sends a complete JSON message that you have already encoded, without parsing or serializing it again. It returns `true` after the open WebSocket accepts the text and `false` when the socket is absent, connecting, closing or closed, including during SSR. It never queues a message for reconnect. A `true` result is local transport acceptance, not confirmation from the server. Pass a primitive string containing valid JSON; non-string input throws `TypeError`, and errors from `WebSocket.send` propagate. Available on the 0.6 prerelease line.

**If you pass custom options** (like a non-default `path`), call `connect()` before any `on()`, `status`, `ready()`, or `once()` calls. Those functions auto-connect with defaults, and the connection is locked once created. A console warning will fire if your options are ignored due to ordering:

```js run
import { connect } from "svelte-adapter-uws/client";

const ws = connect({
  url: "wss://my-app.com/ws", // full URL for cross-origin / native app usage (overrides path)
  path: "/ws", // default: '/ws'
  reconnectInterval: 3000, // default: 3000 ms
  maxReconnectInterval: 300000, // default: 300000 ms
  maxReconnectAttempts: Infinity, // default: Infinity
  debug: true, // default: false - turn this on to see everything!
});

// With debug: true, you'll see every WebSocket event in the browser console:
//   [ws] connected
//   [ws] subscribe -> todos
//   [ws] <- todos created { id: 1, text: "Buy milk" }
//   [ws] send -> { type: "ping" }
//   [ws] disconnected
//   [ws] queued -> { type: "important" }
//   [ws] resubscribe-batch -> ['todos', 'chat']
//   [ws] flush -> { type: "important" }

// Manual topic management
ws.subscribe("chat");
ws.unsubscribe("chat");

// Send returns true for local admission, false when disconnected
ws.send({ type: "ping" });

// Send with queue (messages queue up while disconnected, flush on reconnect)
ws.sendQueued({ type: "important", data: "..." });

// Permanent disconnect (won't auto-reconnect)
ws.close();
```

### RPC-only clients

`connectCore(options)` opens the same shared socket as `connect()`. Use
`send()`, `sendQueued()`, `sendSerialized()` and `onRequest()` without
loading topic stores. The connection exposes status, failure, overload
and revocation stores and a `close()` method.

Import `connectCore` from `svelte-adapter-uws/client/core` to defer topic
code until a view needs it. A later dynamic import of
`svelte-adapter-uws/client` can subscribe on the existing connection.
For a bundle that only uses RPC, either entry works.
See [connection options](./docs/connection-url-provider.md).

### Automatic connection behaviors

The client handles several edge cases automatically, with no configuration required:

**Exponential backoff with proportional jitter**: each reconnect attempt waits longer than the previous one. The jitter is +-25% of the base delay (not a fixed +-500ms), so at high attempt counts thousands of clients are spread over a wide window rather than clustering.

**Page lifecycle**: when a browser tab resumes from background or a phone is unlocked, the client reconnects immediately instead of waiting for the backoff timer; browsers often close WebSocket connections silently when a tab is hidden. On `pagehide` it closes its socket normally (code 1000) and stops reconnecting, so the page can enter the back/forward cache instead of holding a socket the server will idle-drop, and on `pageshow` (or the page turning visible, should that come first) it reconnects at once with its resume offsets intact. A background page's timers run late or not at all, so whenever the page becomes visible, is unfrozen (`resume`) or comes back online, the client re-arms them against their real deadlines: an overdue reconnect runs now, and an open socket quiet for more than a few seconds is probed at once.

**Suspend detection**: a device sleep freezes the monotonic clock while the wall clock keeps counting, so on wake the client compares the two deltas. When the gap exceeds 60 seconds and the socket has not delivered a frame in the last few seconds, a still-open socket is not trusted - the server has usually idle-dropped it without the close frame ever arriving - and the client force-reconnects immediately with a session resume, instead of showing frozen data until the silence detector catches up. A socket that provably survived the sleep (a fresh frame already arrived) is left alone. Checked when the tab becomes visible, when it hides, and on the 30-second detector tick, so a lid-close on a visible tab is caught whichever event fires first.

**Batch resubscription**: on reconnect, all topics are resubscribed in batched `subscribe-batch` messages. Each batch stays under the server's 8 KB control-message ceiling and 256-topic-per-batch cap. For typical apps (under 200 topics with short names) this is a single frame; larger sets are automatically chunked.

**Microtask-batched initial subscribes**: multiple `subscribe(topic)` calls landing in the same microtask coalesce into one `subscribe-batch` wire frame. A page that mounts many topic stores in a tight loop (a multi-stream dashboard, a `svelte-realtime` page initializing 5 stream RPCs) triggers the server's `subscribeBatch` hook ONCE instead of the per-topic `subscribe` hook N times. Single-topic case stays as a plain `subscribe` frame for the minimal-change wire shape. Same chunking limits as the reconnect path. Topics are still added to the local subscription set synchronously, so a disconnect between the call and the microtask flush loses nothing - the reopen path picks them up. **Test-code note**: code asserting on the exact wire shape of two same-microtask subscribes seeing two `subscribe` frames now sees one `subscribe-batch` frame; use `.find(m => m.type === 'subscribe-batch' && m.topics.includes(...))` instead.

**Liveness probe and zombie detection**: the transport's own ping/pong never reaches page script, so a socket whose path died without a close (a dropped mobile radio, a NAT that forgot the mapping, a wedged proxy) reads open forever. The client advertises the `liveness:1` capability; once the server confirms it, a socket that has received nothing for 30 to 35 seconds (drawn once per connection, so one broadcast's quiet subscribers do not probe together) gets a small `{"type":"liveness"}` frame the server answers in kind, and when no inbound frame arrives within 15 seconds the socket is dropped at once - no closing handshake the dead peer would never answer - and reconnected with resume. A probe whose budget timer itself ran late (a throttled background tab) is asked again rather than condemned; one queued behind outbound data gets more time while that data drains, and at most three more budgets while it does not. Against a server that does not confirm the token, the client instead drops a socket after more than 150 seconds of complete silence (2.5x the server's idle timeout), checked every 30 seconds.

<a id="origin-validation"></a>

### Cross-origin and native app usage

By default, the client derives the WebSocket URL from `window.location`. If your client runs on a different origin - a mobile app (Svelte Native, React Native), a standalone Node.js script, or any context where the backend lives elsewhere - pass a `url` to connect to it directly:

<!-- doc-code: no-run reason="external-service: opens a live WebSocket connection" -->
```js
import { connect, on } from "svelte-adapter-uws/client";

connect({ url: "wss://my-app.com/ws" });

const todos = on("todos");
```

When `url` is set, `path` is ignored and the `window` check is bypassed, so the client works in environments without a browser DOM. All other features (reconnect, backoff, batch resubscription, topic stores) work the same way. For deployments that admit sockets with single-use URL credentials, pass an async `resolveUrl` provider instead (mutually exclusive with `url`); see [per-attempt connection URL provider](./docs/connection-url-provider.md).

**TypeScript migration.** Replace `interface AppOptions extends ConnectOptions { label: string }` with `type AppOptions = ConnectOptions & { label: string }`. When storing options, use `const options = { url, refreshOnUnauthorized: false } satisfies ConnectOptions` to keep the literal `false` type. You can also omit the flag because it defaults to `false`.

> **Note:** Your server's `allowedOrigins` config must include the origin your client connects from (or `'*'` during development). See the [cross-origin and native app usage](#cross-origin-and-native-app-usage) section.

---

## Seeding initial state

When a client connects, there's a window between the WebSocket opening and the client's topic subscriptions being processed. Any `platform.publish()` calls that happen during `open` will be missed by the connecting client, because it hasn't subscribed to those topics yet.

This matters most with `count()`. If your `open` hook does `platform.topic('online').set(total)`, the connecting client won't see it - the `set` event is broadcast before the client's `subscribe` message arrives.

The fix is to use the `subscribe` hook instead of (or alongside) `open` to send the current value directly to the subscribing client:

```js run
// src/hooks.ws.js
let online = 0;

export function open(ws, { platform }) {
  online++;
  platform.topic("online").set(online); // broadcasts to already-subscribed clients
}

export function subscribe(ws, topic, { platform }) {
  // When a client subscribes to 'online', send it the current count
  if (topic === "online") {
    platform.send(ws, "online", "set", online);
  }
}

export function close(ws, { platform }) {
  online--;
  platform.topic("online").set(online);
}
```

```svelte
<!-- src/routes/+page.svelte -->
<script>
  import { count } from 'svelte-adapter-uws/client';

  const online = count('online');
</script>

<p>{$online} online</p>
```

The `subscribe` hook fires at the right moment - after the client is actually subscribed to the topic. `platform.send()` sends only to that one client, so it gets the current value without waiting for the next broadcast.

This same pattern works for any topic where new subscribers need to see the current state. For a CRUD list, you could send the full dataset in `subscribe`:

```js
// src/hooks.ws.js
export async function subscribe(ws, topic, { platform }) {
  if (topic === "todos") {
    const todos = await db.getTodos();
    for (const todo of todos) {
      platform.send(ws, "todos", "created", todo);
    }
  }
}
```

```svelte
<script>
  import { crud } from 'svelte-adapter-uws/client';

  // No need for load() data - the subscribe hook seeds the list
  const todos = crud('todos');
</script>

{#each $todos as todo (todo.id)}
  <p>{todo.text}</p>
{/each}
```

---

## Plugins

Compose opt-in server and client primitives with the [plugin examples for this release](./docs/plugins.md). Custom plugins account for topic membership and register [library-owned subscribe gates](./docs/tenancy.md#library-owned-subscribe-gates) through `svelte-adapter-uws/subscriptions`.

### Authorization model

See [Authorization model](./docs/plugins.md#authorization-model).

### Middleware

`svelte-adapter-uws/plugins/middleware`: see [Middleware](./docs/plugins.md#middleware).

#### Setup

See [Setup](./docs/plugins.md#setup).

#### Usage

See [Usage](./docs/plugins.md#usage).

#### API

See [API](./docs/plugins.md#api).

#### Limitations

See [Limitations](./docs/plugins.md#limitations).

### Replay (SSR gap)

`svelte-adapter-uws/plugins/replay`, `svelte-adapter-uws/plugins/replay/client`: see [Replay (SSR gap)](./docs/plugins.md#replay-ssr-gap).
`replay.publish()` returns a [storage and delivery outcome](./docs/plugins.md#publish-outcomes-and-failure-policy).
Check `result.outcome` before retrying a write.
Check `replay.features?.callerSeq === true` on the installed buffer before passing a source sequence.

#### How it works

See [How it works](./docs/plugins.md#how-it-works).

#### Setup

See [Setup](./docs/plugins.md#setup-1).

#### Server API

See [Server API](./docs/plugins.md#server-api).

#### Client API

See [Client API](./docs/plugins.md#client-api).

#### Limitations

See [Limitations](./docs/plugins.md#limitations-1).

### Dedup (idempotency window)

`svelte-adapter-uws/plugins/dedup`: see [Dedup (idempotency window)](./docs/plugins.md#dedup-idempotency-window).

#### Setup

See [Setup](./docs/plugins.md#setup-2).

#### Usage

See [Usage](./docs/plugins.md#usage-1).

#### API

See [API](./docs/plugins.md#api-1).

#### Options

See [Options](./docs/plugins.md#options).

#### Limitations

See [Limitations](./docs/plugins.md#limitations-2).

### Presence

`svelte-adapter-uws/plugins/presence`, `svelte-adapter-uws/plugins/presence/client`: see [Presence](./docs/plugins.md#presence). To revoke all local sockets for an application identity and release held presence, use [createRevocation](./docs/plugins.md#identity-revocation).

#### Setup

See [Setup](./docs/plugins.md#setup-3).

#### Binary wire mode

See [Binary wire mode](./docs/plugins.md#binary-wire-mode).

#### Server API

See [Server API](./docs/plugins.md#server-api-1).

#### Wire format

See [Wire format](./docs/plugins.md#wire-format).

#### Client API

See [Client API](./docs/plugins.md#client-api-1).

#### How multi-tab dedup works

See [How multi-tab dedup works](./docs/plugins.md#how-multi-tab-dedup-works).

#### Field-level updates and transient fields

See [Field-level updates and transient fields](./docs/plugins.md#field-level-updates-and-transient-fields).

#### Limitations

See [Limitations](./docs/plugins.md#limitations-3).

### Typed channels

`svelte-adapter-uws/plugins/channels`, `svelte-adapter-uws/plugins/channels/client`: see [Typed channels](./docs/plugins.md#typed-channels).

#### Setup

See [Setup](./docs/plugins.md#setup-4).

#### Server API

See [Server API](./docs/plugins.md#server-api-2).

#### Client API

See [Client API](./docs/plugins.md#client-api-2).

#### Limitations

See [Limitations](./docs/plugins.md#limitations-4).

### Throttle/debounce

`svelte-adapter-uws/plugins/throttle`: see [Throttle/debounce](./docs/plugins.md#throttledebounce).

#### Setup

See [Setup](./docs/plugins.md#setup-5).

#### Usage

See [Usage](./docs/plugins.md#usage-2).

#### API

See [API](./docs/plugins.md#api-2).

#### How throttle works

See [How throttle works](./docs/plugins.md#how-throttle-works).

#### How debounce works

See [How debounce works](./docs/plugins.md#how-debounce-works).

#### Limitations

See [Limitations](./docs/plugins.md#limitations-5).

### Rate limiting

`svelte-adapter-uws/plugins/ratelimit`: see [Rate limiting](./docs/plugins.md#rate-limiting).

#### Setup

See [Setup](./docs/plugins.md#setup-6).

#### Usage

See [Usage](./docs/plugins.md#usage-3).

#### API

See [API](./docs/plugins.md#api-3).

#### Options

See [Options](./docs/plugins.md#options-1).

#### Attribution and tenant fair-share

See [Attribution and tenant fair-share](./docs/plugins.md#attribution-and-tenant-fair-share).

#### Limitations

See [Limitations](./docs/plugins.md#limitations-6).

### Cursor (ephemeral state)

`svelte-adapter-uws/plugins/cursor`, `svelte-adapter-uws/plugins/cursor/client`, `svelte-adapter-uws/plugins/cursor/store`. See [Cursor (ephemeral state)](./docs/plugins.md#cursor-ephemeral-state).

#### Setup

See [Setup](./docs/plugins.md#setup-7).

#### Cutting cursor volume (opt-in reducers)

See [Cutting cursor volume (opt-in reducers)](./docs/plugins.md#cutting-cursor-volume-opt-in-reducers).

#### Wire shape

See [Wire shape](./docs/plugins.md#wire-shape).

#### Binary wire mode

See [Binary wire mode](./docs/plugins.md#binary-wire-mode-1).

#### Server usage

See [Server usage](./docs/plugins.md#server-usage).

#### Client usage

See [Client usage](./docs/plugins.md#client-usage).

#### Accessible cursor composition

See [Accessible cursor composition](./docs/plugins.md#accessible-cursor-composition).

#### Canvas rendering (worker offload)

See [Canvas rendering (worker offload)](./docs/plugins.md#canvas-rendering-worker-offload).

#### Smooth remote cursors (`smooth`)

See [Smooth remote cursors (`smooth`)](./docs/plugins.md#smooth-remote-cursors-smooth).

#### Server API

See [Server API](./docs/plugins.md#server-api-3).

#### How throttle works

See [How throttle works](./docs/plugins.md#how-throttle-works-1).

#### Limitations

See [Limitations](./docs/plugins.md#limitations-7).

### Smooth (prediction and reconciliation)

`svelte-adapter-uws/plugins/smooth`, `svelte-adapter-uws/plugins/smooth/client`: see [Smooth (prediction and reconciliation)](./docs/plugins.md#smooth-prediction-and-reconciliation).

#### Deterministic shared random

`svelte-adapter-uws/plugins/smooth/random`: see [Deterministic shared random](./docs/plugins.md#deterministic-shared-random).

### CRDT documents (replicas, sync, persistence)

`svelte-adapter-uws/plugins/crdt`, `svelte-adapter-uws/plugins/crdt/replica`, `svelte-adapter-uws/plugins/crdt/channel`: see [CRDT documents (replicas, sync, persistence)](./docs/plugins.md#crdt-documents-replicas-sync-persistence).

#### CRDT binary client sink

`svelte-adapter-uws/plugins/crdt/client`: see [CRDT binary client sink](./docs/plugins.md#crdt-binary-client-sink).

### Queue (ordered delivery)

`svelte-adapter-uws/plugins/queue`: see [Queue (ordered delivery)](./docs/plugins.md#queue-ordered-delivery).

#### Setup

See [Setup](./docs/plugins.md#setup-8).

#### Usage

See [Usage](./docs/plugins.md#usage-4).

#### API

See [API](./docs/plugins.md#api-4).

#### Options

See [Options](./docs/plugins.md#options-2).

#### Shedding

See [Shedding](./docs/plugins.md#shedding).

#### Observability

See [Observability](./docs/plugins.md#observability).

#### Limitations

See [Limitations](./docs/plugins.md#limitations-8).

### Lock (per-key serialization)

`svelte-adapter-uws/plugins/lock`: see [Lock (per-key serialization)](./docs/plugins.md#lock-per-key-serialization).

#### Setup

See [Setup](./docs/plugins.md#setup-9).

#### Usage

See [Usage](./docs/plugins.md#usage-5).

#### Bounded wait with `maxWaitMs`

See [Bounded wait with `maxWaitMs`](./docs/plugins.md#bounded-wait-with-maxwaitms).

#### API

See [API](./docs/plugins.md#api-5).

#### Options

See [Options](./docs/plugins.md#options-3).

#### Limitations

See [Limitations](./docs/plugins.md#limitations-9).

### Session (in-process store with sliding TTL)

`svelte-adapter-uws/plugins/session`: see [Session (in-process store with sliding TTL)](./docs/plugins.md#session-in-process-store-with-sliding-ttl).

#### Setup

See [Setup](./docs/plugins.md#setup-10).

#### Usage

See [Usage](./docs/plugins.md#usage-6).

#### API

See [API](./docs/plugins.md#api-6).

#### Options

See [Options](./docs/plugins.md#options-4).

#### Limitations

See [Limitations](./docs/plugins.md#limitations-10).

### Broadcast groups

`svelte-adapter-uws/plugins/groups`, `svelte-adapter-uws/plugins/groups/client`: see [Broadcast groups](./docs/plugins.md#broadcast-groups).

#### Setup

See [Setup](./docs/plugins.md#setup-11).

#### Server usage

See [Server usage](./docs/plugins.md#server-usage-1).

#### Client usage

See [Client usage](./docs/plugins.md#client-usage-1).

#### Server API

See [Server API](./docs/plugins.md#server-api-4).

#### Options

See [Options](./docs/plugins.md#options-5).

#### Limitations

See [Limitations](./docs/plugins.md#limitations-11).

## Deploying with Docker

uWebSockets.js is a native C++ addon, so your Docker image needs to match the platform it was compiled for. Build inside the container to be safe.

```dockerfile
FROM node:22-trixie-slim AS build

# The pinned HTTPS archive needs no Git client or native compiler.

WORKDIR /app

COPY package*.json ./
RUN npm ci

COPY . .
RUN npm run build

# Runtime stage - keep the same glibc >= 2.38 family as the build stage.
FROM node:22-trixie-slim

WORKDIR /app
COPY --from=build /app/build build/
COPY --from=build /app/node_modules node_modules/
COPY package.json .

EXPOSE 3000
CMD ["node", "build"]
```

With TLS:

```dockerfile
CMD ["sh", "-c", "SSL_CERT=/certs/cert.pem SSL_KEY=/certs/key.pem node build"]
```

With environment variables:

```bash
docker run -p 3000:3000 \
  -e PORT=3000 \
  -e ORIGIN=https://example.com \
  my-app
```

> **Important:** Use Debian Trixie or Ubuntu 24.04+ based images (glibc >= 2.38). Bookworm-based images (`node:*-slim`, `node:*-bookworm`) ship glibc 2.36 which is too old for uWebSockets.js. Don't use Alpine either - uWebSockets.js binaries are compiled against glibc, not musl.

---

## Clustering

The adapter supports multi-core scaling with two modes, auto-selected based on platform.

Set the `CLUSTER_WORKERS` environment variable to enable it:

```bash
# Use all available CPU cores
CLUSTER_WORKERS=auto node build

# Fixed number of workers
CLUSTER_WORKERS=4 node build

# Combined with other options
CLUSTER_WORKERS=auto PORT=8080 ORIGIN=https://example.com node build
```

If a worker crashes, it is automatically restarted with exponential backoff (100ms initial, doubling up to 5s, max 50 attempts before the primary exits). On `SIGTERM`/`SIGINT`, the primary tells all workers to drain in-flight requests and shut down gracefully. A worker leaves through the adapter's own exit path - an uncaught exception, a failed internal check, the primary's request, shutdown - which closes the sockets it holds before the thread ends. Code running in a worker should throw, or let shutdown run, rather than call `process.exit()` or `process.abort()`: those end the thread at once around sockets uWS still holds, and Node then aborts the whole process instead of losing one worker. The adapter does not reroute them, because a replacement could not keep their promise that nothing after the call runs.

The primary thread monitors worker health with a 10-second heartbeat interval. If a worker fails to acknowledge a heartbeat within 30 seconds (stuck event loop, deadlock), the primary terminates it and the restart policy kicks in.

That 30-second timeout applies once a worker has become ready. A separate, more generous **boot deadline** covers the startup window: a worker answers the primary's heartbeats from before its `init` hook runs, so a healthy async init - however slow - keeps acking and is never disturbed, while an init that wedges the event loop (a synchronous infinite loop, a native hang) stops acking and is escalated after `WORKER_BOOT_TIMEOUT_MS` (default 60s, set `0` to disable; a value below two heartbeat intervals (20s) is raised to that floor, since a worker cannot ack before its first ping and its liveness clock then trails by up to one interval between pings) instead of stranding the worker's cluster slot forever. Escalation is the same path a steady-state wedge takes - the worker is asked to close and exit, and a genuinely event-loop-blocked worker that cannot self-close falls through to a whole-process `SIGKILL` that your orchestrator (systemd / Kubernetes / Docker) respawns, because a worker thread holding a uWS App cannot be force-terminated in-process without aborting the process. Two boundaries: a warmup that _synchronously_ blocks the event loop cannot ack and still reads as wedged (keep long warmups async, or off the boot path, if they must run under the deadline); and an `init` that hangs while keeping the event loop _free_ (an `await` that never resolves - a connection to a down dependency with no timeout) keeps acking and is treated as alive, so the boot deadline will not catch it. Give such `init` work its own timeout.

### Clustering modes

**`reuseport`** (Linux default) - each worker binds to the same port via `SO_REUSEPORT`. The kernel distributes incoming connections across all listening workers. There is no single-threaded acceptor bottleneck and no single point of failure - one worker crashing does not affect the others.

**`acceptor`** (macOS/Windows default) - a primary thread creates an acceptor app that receives all connections and distributes them to worker threads via uWS child app descriptors. Works on all platforms.

The mode is auto-detected. Override it explicitly if needed:

```bash
# Force acceptor mode on Linux (e.g. for debugging)
CLUSTER_MODE=acceptor CLUSTER_WORKERS=auto node build
```

Setting `CLUSTER_MODE=reuseport` on non-Linux platforms is an error (SO_REUSEPORT is not reliable outside Linux).

### WebSocket + clustering

`platform.publish()` is automatically relayed across all workers via the primary thread, so subscribers on any worker receive the message. This is built in - no external pub/sub needed. The relay is microtask-batched: a SvelteKit action that calls `publish()` multiple times sends a single IPC message per microtask instead of one per call.

The built-in relay provides cluster-wide **fan-out**, not a multi-origin sequence authority. In a multi-worker runtime, publish calls therefore must either omit the promise with `{ seq:false }`, or carry an externally allocated positive seq with `{ relay:false }` while that external ordered source performs the fan-out (a caller that publishes through a wrapper performing that fan-out passes the seq without `relay` and leaves it to the wrapper; see its documentation). Implicit per-worker counters and numeric seqs sent through the built-in multi-origin relay throw before delivery; this prevents clients observing sequences such as `1, 2, 1` under an unchanged epoch.

If you add your own cross-process messaging (Redis, Postgres LISTEN/NOTIFY, etc.), pass `{ seq: false, relay: false }` to prevent duplicate delivery - your external source already fans out to every worker, so the built-in relay would double it. That applies where your own subscriber delivers locally; when you publish through a wrapper that fans out for you, leave `relay` to the wrapper (see its documentation). To keep the built-in relay between the workers of one process and the external source between processes instead of passing `relay: false`, stamp what you send with `platform.processId` - a non-secret UUID every worker of one process shares, new on each restart - and drop incoming messages that carry your own process's id. In a multi-worker runtime only `seq: false` (or `null`) publishes can take that route, because the implicit counter is refused on any relay setting and a numeric seq is refused on the built-in relay. `platform.sendCoalesced` is per connection and never relayed; follow the local loop with [`platform.relayCoalesced`](#platformrelaycoalescedtopic-event-data-coalescekey) to reach the other workers' subscribers. A registered wire codec is re-encoded on each receiving worker for its binary-capable subscribers; an encode that throws or returns an invalid payload there sends that frame as JSON and reports `relay.codec.failed` instead of throwing, and a stateful codec's affected connection stays on JSON until it reconnects. A connection there that needs a frame's JSON form when the value has none does not receive that frame and is reported as `wire.json-fallback.unserializable`, the same report a local publish gives a connection that needs the JSON form only after its seq was stamped.

Per-worker limitations (acceptable for most apps):

- `platform.connections` - returns the count for the local worker only
- `platform.subscribers(topic)` - returns the count for the local worker only
- `platform.sendTo(filter, ...)` - iterates the local worker's connections only, no cross-worker relay
- `platform.closedWsAborts` - per-worker counter; sum across workers for cluster total
- `platform.assertions` - per-worker counter Map

### Shared memory across workers, and compute workers

By default every worker is an island - there is no seam to hand them shared state, and every worker listens, so a latency-critical compute loop competes with connection I/O on the same thread. Two options change that.

**`primaryInit`** runs once in the primary thread, before any worker spawns. Use it to allocate cross-worker shared memory - a `SharedArrayBuffer`, SPSC/MPSC rings, a `MessagePort` - that every worker then receives with the same references, no race. Its return value is surfaced to the `init` hook as `workerData`, and is replayed _identically_ when a crashed worker respawns (a fresh buffer would be a different world). It is a **module path** (like `metrics`), not a live function: adapter options are serialized into the build, so a function passed inline to `adapter()` could never reach the runtime. The module is bundled as its own isolated entry, so the primary loads only it - never the app graph - and a top-level side effect in `hooks.ws` never runs in the supervisor.

**`workers: { compute }`** splits the `CLUSTER_WORKERS` pool into I/O workers (listen + serve) and `compute` dedicated compute workers that fire `init` (receiving the shared memory via `workerData`) but never bind a listen socket - so a tick loop pays no connection-I/O jitter - all under the same lifecycle (drain, crash-respawn with identical `workerData`, heartbeat, metrics). I/O workers = total - compute.

```js
// src/lib/server/cluster.js
export default function primaryInit({ env }) {
  const world = new SharedArrayBuffer(WORLD_BYTES);
  return { world }; // -> every worker's init({ workerData }) sees the same buffer
}

// vite.config.ts - inside sveltekit({ adapter: ... })
adapter({
  websocket: {
    primaryInit: "./src/lib/server/cluster.js",
    workers: { compute: 2 }, // of CLUSTER_WORKERS total; the rest serve connections
  },
});

// src/hooks.ws.js
export function init({ platform, workerData }) {
  const view = new Int32Array(workerData.world); // shared across all workers
  // ...I/O workers read/write it per request; compute workers drive it on a tick
}
```

```bash
# 12 workers: 10 serve connections, 2 run the shared-memory compute loop
CLUSTER_WORKERS=12 node build
```

General-purpose beyond simulations: a cross-worker LRU cache, a shared rate-limit / token-bucket table, shared metric counters, or shared model weights. No effect in single-process mode (`workerData` is `null`); with neither option set, behavior is byte-identical to a cluster without them.

### Cross-worker state-divergence detection

The relay carries each published message to every worker, so under healthy operation every worker has seen the same set of published messages per topic. Optionally, the cluster can watch for the case where it has _not_ - a relay frame that reached some workers but not another (a partial fan-out, a frame a worker failed to apply). This shows up as workers disagreeing on the highest sequence number they have delivered for a topic.

Enable it with `stateHashIntervalMs` (clustered mode only):

```js
// vite.config.ts - inside sveltekit({ adapter: ... })
adapter({
  websocket: {
    stateHashIntervalMs: 30000, // each worker reports a state hash every ~30s
  },
});
```

When set, each worker periodically folds a structure-only projection of its relay state into two 32-bit hashes - one over ACTIVE topics (sequence moved within the last reporting window) and one over QUIET topics - and reports them to the primary, which buckets reports by its own clock (worker clock skew never matters) and compares once every live worker has reported. **Only the integer hashes and the worker's thread id cross until a mismatch is proven - no topic strings, payloads, or client identity.** The split is what makes the restart switch safe on a real deployment: only the ACTIVE comparison carries restart authority, and only after the SAME SET of disagreeing workers persists across two consecutive completed epochs - keyed to the partition, so a standing fork whose hashes move with traffic still accumulates while two unrelated one-epoch skew artifacts on different workers never add up to a restart. A QUIET-topic disagreement is expected lifecycle - a restarted worker holds none of its siblings' history for topics nobody is publishing, and can never re-learn it - so it is reported once per distinct constellation as the log-only `divergence.quiet-state` warning and **never** triggers a restart; without the split, one permanently quiet topic kept a respawn's hash disagreeing forever and the repair switch became a kill loop on an idle cluster.

On a mismatch the primary emits only an opaque `diagnosticId`, then asks the live workers for a bounded second-stage snapshot. Each worker HMACs topic names with a random key that exists only for that primary lifetime and reports at most 64 keyed stream ids with their highest sequence. The primary classifies differing maxima as a `tail-sequence-gap` with a numeric lower bound; missing streams, truncated evidence, and missing worker reports remain explicitly inconclusive instead of being mislabeled as frame loss. It retains eight records, replicates them to every worker (including replacements), and rotates all keyed identifiers on process restart.

Default `platform.introspect()` output lists only recent diagnostic ids and counts. Detailed keyed stream evidence requires exact-id lookup through svelte-realtime's fail-closed admin plane:

```text
[primary] state-divergence diagnosticId=6e5f7c2e-...
GET /__realtime/diagnostics/6e5f7c2e-...
```

That HTTP lookup exists only when `realtime({ admin: { requires } })` is configured, runs the mandatory authorization check before touching the record, returns `404` for unknown/expired ids, and carries `cache-control: no-store`. `platform.diagnostic(id)` is the underlying server primitive; never place it on a public route. Raw topic names are absent even from the authenticated response.

The same interval uses [bounded relay-contiguity tracking](./docs/operations/v1/state-delivery.md#diagnostic-retention) to check for a **lost interior frame**, which the hash comparison structurally cannot see: a worker that received frames 2 and 3 of a stream and one that received 1, 2 and 3 both top out at 3, so their hashes agree exactly. Each worker numbers the frames it hands to the relay, per topic, and a receiver that finds a hole in that numbering has lost data - it does not need to be compared against anyone to know that, so it reports it directly rather than being voted on:

```
[lantean/diagnostic source=svelte-adapter-uws component=runtime.relay-gap event=runtime.relay-gap.detected severity=error] This worker is missing relayed state that sibling workers received. {"count":1,"originWorker":3,"fromOrdinal":7,"toOrdinal":7,...}
[primary] relay-gap worker=5 frames=1
```

A hole is only reported once it has outlived any plausible in-process reorder, so a frame that is merely late is never called lost, and each loss is reported once rather than restated on every interval. When a `metrics` registry is configured the frames are counted on `relay_gap_frames_total`. `RESTART_ON_STATE_DIVERGENCE=1` also covers this case, and unambiguously: the worker that reports the gap is the worker that lost the data, so there is no majority to weigh. The affected clients hear too, not just the operator: a confirmed loss on a sequence-lane topic leaves every subscriber on that worker with a resume watermark already **past** the hole (a later reconnect gap-fills from after frames the client never received, so the desync would survive every reconnect), so on the same drain the worker sends each affected subscriber that negotiated the `relay.resync:1` capability - the bundled client always does - an unsolicited `gap` marker on `__replay:{topic}` with the proven-lost count. The client drops the poisoned offset and epoch, and the marker surfaces through the event stores so the application (or `svelte-realtime`) can re-snapshot, staggered by a de-herd window sized to the topic's local subscriber count (capped at two seconds); the diagnostic above reports `signalledClients`. A socket refusing even the marker past its backpressure ceiling is closed `1013` - it can no longer be told its state is wrong, and staying connected would leave it silently wrong forever. The marker only reaches sockets still connected at the drain, so the same drain also mints the topic a new epoch on the losing worker: a subscriber that took the stepping sequences and disconnected before the loss was confirmed - or one that never advertised the capability - presents its pre-loss offset and epoch on a later resume and cold-rehydrates instead of gap-filling past the hole. The mint is worker-local on purpose: each worker's generation is already its own random latch, so a pre-loss offset could only ever gap-fill on the worker whose ack minted its epoch (a resume landing on any sibling already answers mismatch), and re-minting closes exactly that one remaining lane. A client that resumes without presenting epochs is treated as a match by the protocol's own rule and is the one resume shape nothing repairs. `{ seq: false }` topics are out of scope for both halves: there is no offset to poison, and each such lane owns its own reconvergence (presence's roster heartbeat, cursor's absolute frames).

This is observe-only by default: a divergence is logged, and (when a [`metrics`](#backpressure-and-connection-limits) registry is configured) the `state_divergence_total` counter is incremented. It never costs anything in single-process mode or when `stateHashIntervalMs` is `0` (the default) - no reporter timer is scheduled.

To have the primary automatically terminate a diverged (minority) worker so it restarts and re-converges, set the `RESTART_ON_STATE_DIVERGENCE=1` environment variable. This is **off by default** - a diverged worker is left running and only logged, because terminating a worker is disruptive and the right response is often operator judgement, not an automatic kill:

```bash
CLUSTER_WORKERS=auto RESTART_ON_STATE_DIVERGENCE=1 node build
```

Divergence between workers in the built-in relay indicates a framework or plugin bug and is worth reporting. Note that topics fed from an _external_ pub/sub source (passed with `{ relay: false }`) never travel the in-process relay, so the gap detector - which numbers relayed frames - has nothing to check for them. They are still included in the divergence hash, which projects the whole sequence map regardless of how a topic was published.

### Per-worker consistency auditor

Each worker runs a background consistency auditor that checks the framework's structural invariants - for example, that every connection's subscription bookkeeping is internally consistent - against a snapshot of its live connections. It is **on by default** and zero-config; it exists to turn a silent state-corruption bug into a loud, logged signal.

It is built to be safe and cheap:

- **Off the hot path.** Publish, send, subscribe, and close do not call the auditor. It reads state the worker already maintains on a slow, jittered, unref'd timer that never holds the event loop open.
- **Bounded.** It audits a fixed slice of connections per tick, walked round-robin, so a worker with a million connections does a constant amount of work each tick regardless of how many connections it holds.
- **Structure-only.** The snapshot carries no payloads, no topic strings, and no client identity beyond the per-connection session id used as a log label.
- **Soft by default.** A detected violation logs an `[lantean/diagnostic source=svelte-adapter-uws component=runtime.assertion event=invariant.violated severity=warn]` line and increments the queryable [`platform.assertions`](#platformassertions) counter; it does **not** terminate the worker. The single exception is a subscription slot that has become corrupt (a non-`Set`, which cannot heal): if it persists across two consecutive audits, it escalates to a deferred worker restart (exit code 78), the same code the cross-worker divergence restart uses.

The cadence is configurable, and `0` disables the auditor entirely:

```js
// vite.config.ts - inside sveltekit({ adapter: ... })
adapter({
  websocket: {
    consistencyAuditIntervalMs: 5000, // default; 0 disables the auditor and its timer
  },
});
```

Unlike the state-divergence reporter, the auditor runs in single-process **and** clustered deployments alike - it is a per-worker net, not a cross-worker comparison.

### Docker / multi-process deployments (Linux)

On Linux, `SO_REUSEPORT` is set on every `app.listen()` call - including single-process mode. This means multiple independent `node build` processes can bind to the same port without any adapter-level clustering. The kernel distributes connections across them.

If you already have external pub/sub (Redis, Postgres LISTEN/NOTIFY) handling cross-process messaging, you do not need `CLUSTER_WORKERS` at all. Just run multiple replicas and let your infrastructure handle the rest:

The container policy must name the same three boundaries as the systemd unit: process restart, `/readyz` routing health, and enough `SIGTERM` grace for the routing delay plus shutdown budget. This example covers Docker Compose (`restart`) and Swarm (`deploy.restart_policy`); the scheduler or load balancer must remove an unhealthy replica from routing, because a Compose health check labels readiness but does not itself restart a live unhealthy process:

```yaml
services:
  app:
    image: ghcr.io/your-org/your-app:latest
    init: true
    restart: unless-stopped
    stop_signal: SIGTERM
    stop_grace_period: 45s
    environment:
      NODE_ENV: production
      HOST: 0.0.0.0
      PORT: 3000
      SHUTDOWN_DELAY_MS: 5000
      SHUTDOWN_TIMEOUT: 30
    expose:
      - "3000"
    healthcheck:
      test:
        - CMD
        - node
        - -e
        - >-
          fetch('http://127.0.0.1:3000/readyz')
          .then((response) => { if (!response.ok) process.exit(1); })
          .catch(() => process.exit(1))
      interval: 10s
      timeout: 3s
      retries: 3
      start_period: 30s
    deploy:
      replicas: 4
      restart_policy:
        condition: any
        delay: 2s
      update_config:
        order: start-first
        monitor: 45s
```

Each replica is a plain single-process `node build`. No coordinator thread, no built-in relay. The explicit supervisor policy restores a process after a fatal exit or `SIGKILL`; Redis or Postgres handles cross-process messaging. A health-aware ingress must route only to replicas whose `/readyz` check passes. The complete copyable file is [`examples/deployment/compose.yaml`](./examples/deployment/compose.yaml).

If you instead use `network_mode: host`, containers share the host network stack directly - no port mapping needed, and services like Postgres and Redis are reachable via `127.0.0.1`. This avoids Docker bridge DNS and gives the best network performance. Every app process uses `SO_REUSEPORT`, but a container-local `/readyz` check is meaningful only when it reaches that replica rather than another process sharing the host port; keep the health check in an isolated container network or probe each replica through an unshared endpoint.

**When to use what:**

- **`CLUSTER_WORKERS`** - single-machine deployments without Docker/k8s/systemd managing processes for you
- **Docker replicas** - production deployments where your infrastructure already handles process management and you have external pub/sub for cross-process messaging

---

## OS tuning for production

For a deployment targeting a high concurrent-connection count, measure host
limits before copying any tuning values. The examples below are starting
points, not universal settings; validate them against the kernel, container,
service manager, workload, and rollback procedure you actually run.

### Kernel parameters

Add to `/etc/sysctl.conf` and run `sysctl -p`:

```
net.ipv4.tcp_max_syn_backlog = 4096   # pending TCP connection queue
net.ipv4.tcp_tw_reuse = 1             # reuse TIME_WAIT sockets faster
net.core.somaxconn = 4096             # listen() backlog limit
fs.file-max = 1024000                 # system-wide file descriptor limit
net.netfilter.nf_conntrack_max = 262144  # connection tracking table size (default 65536 fills up fast under load, drops ALL new TCP including SSH)
net.ipv4.tcp_fastopen = 3             # TCP Fast Open for both client and server (saves 1 RTT on reconnecting clients)
net.ipv4.tcp_defer_accept = 5         # don't wake the app until data arrives (ignores port scanners and half-open probes)
```

**TCP Fast Open** (`tcp_fastopen = 3`) lets a returning client send data in the SYN packet, eliminating one round-trip for the first request after a short idle. Browsers and HTTP clients that support TFO will use it automatically. The value `3` enables it for both incoming (server) and outgoing (client) connections.

**TCP Defer Accept** (`tcp_defer_accept = 5`) keeps the kernel from delivering the accepted socket to the application until data arrives. Port scanners, SYN probes, and clients that open a TCP connection but send nothing are handled at the kernel level rather than consuming event loop time. The value is the timeout in seconds before a data-less connection is dropped.

### File descriptor limits

Add to `/etc/security/limits.conf` (takes effect on next login):

```
*     soft  nofile  1024000
*     hard  nofile  1024000
root  soft  nofile  1024000
root  hard  nofile  1024000
```

The wildcard `*` does not apply to the root user on most Linux distributions. If the app runs as root (common in Docker), the explicit `root` lines are required.

### Docker

If running in Docker, the container also needs raised limits. Add to your `docker-compose.yml`:

```yaml
services:
  app:
    ulimits:
      nofile:
        soft: 65536
        hard: 65536
```

**Guarantee:** A process cannot keep more sockets open than its file-descriptor
soft limit permits, and descriptors used by files, pipes, and other sockets
reduce the remaining WebSocket capacity.

**Requires:** Inspect the deployed process's actual soft limit rather than
assuming `1024`; container, service-manager, login-shell, and host limits can
differ. One established WebSocket normally consumes one descriptor, but the
application needs headroom for every other descriptor it owns.

**In the adapter repository**, run `npm exec vitest -- run test/fd-limit.test.js test/fd-limit-real.test.js test/metrics-snapshot.test.js`;
the suites pin the warning's content and its `8192` floor, boot the built runtime
to verify the warning and exported descriptor gauges, and check how the
`open_fds` and `fd_soft_limit` gauges merge across workers.

The server checks this at boot: when the soft limit is below 8192 it logs a warning with the remediation above, so a low-limit deployment is caught before the first connection storm instead of during it. With the [`metrics`](#backpressure-and-connection-limits) option configured, the `open_fds` and `fd_soft_limit` gauges chart the live headroom.

For a deeper walkthrough, see [Millions of active WebSockets with Node.js](https://unetworkingab.medium.com/millions-of-active-websockets-with-node-js-7dc575746a01) from the uWebSockets.js authors.

### Stress testing: run it from the server

If a stress client reaches a remote server through NAT or another stateful
middlebox, that device can become the connection ceiling before the server.

Symptoms of NAT table exhaustion:

- Connection ceiling stays fixed regardless of server tuning
- SSH to the server times out during the test
- Other devices on the same WiFi lose internet access
- Server CPU is barely loaded (the server is fine, your router is not)
- Switching your phone from WiFi to mobile data works immediately

To isolate that variable, run the stress test on the server itself (loopback) or
from a controlled machine on the same network, and record which middleboxes the
traffic still crosses.

### Connection management (uWS defaults)

uWebSockets.js manages connection lifecycle at the C++ level. These are its built-in behaviors:

**HTTP keepalive:** uWS closes idle HTTP connections after 10 seconds of inactivity. This is compiled into the C++ layer and is not configurable from JavaScript. Behind a reverse proxy (nginx, Caddy, Cloudflare), the proxy manages keepalive for external clients; uWS handles only the proxy-to-app leg.

**Server identification:** responses carry a `uWebSockets: 20` header naming the stack and its major version, the same way most servers identify themselves through `Server:`. The native library writes it. Adding the same header through the adapter creates a second line. The native binding has an undocumented switch that affects the entire thread, including unrelated apps sharing its event loop. The adapter leaves that switch alone. If you want to omit the header, remove it at a proxy or CDN (`proxy_hide_header uWebSockets;` in nginx or `header -uWebSockets` in Caddy).

**Slow-loris protection:** uWS requires at least 16 KB/second of throughput from each HTTP client. Connections that send data slower than this (a common DoS technique) are dropped by the C++ layer before they reach your application code.

**WebSocket ping/pong:** Set `idleTimeout` in the adapter's `websocket` option (in seconds) to have uWS send automatic WebSocket ping frames and close connections that don't respond. Use whole seconds from 8 through 960 inclusive, or `0` to disable it. The default is 120 seconds. The client store handles pong automatically. That check is the server's view of a dead peer; the client's view is its `liveness:1` probe (see [automatic connection behaviors](#automatic-connection-behaviors)), which works whatever `idleTimeout` is. Setting it to `0` disables the idle timeout, which also disables that liveness check: a connection whose peer has silently gone away is never reaped and keeps its slot.

```js
// vite.config.ts - inside sveltekit({ adapter: ... })
adapter({
  websocket: {
    idleTimeout: 120, // close WS connections silent for 120s
    maxPayloadLength: 16 * 1024 * 1024, // max incoming WS message size
  },
});
```

---

## Performance

### Deterministic CI I/O budgets

Wall-clock benchmarks remain useful for local and scheduled performance work,
but they are too machine-sensitive to gate every change. The regular test suite
therefore also counts operations at the runtime's injectable boundaries. It
pins one cork and one terminal write for transport errors, one write/cork for a
buffered response chunk regardless of body size, one allocation and one payload
copy for an outbound binary frame, a zero-copy inbound payload view,
encode-once fan-out for stateless codecs, and one encoded socket write per
subscriber for a stateful batch regardless of entry count. Each scaling
invariant includes a deliberately failing control so a disconnected counter
cannot turn the gate into a vacuous pass.

These are measured budgets, not timing estimates: lowering a budget is welcome
at any time. Raising one is a design decision and must record the reason beside
the changed budget in the same change. Keep wall-clock evidence in
`bench/`; keep deterministic operation counts in the normal test gate.

### Why uWebSockets.js?

uWebSockets.js is a C++ HTTP and WebSocket server compiled to a native V8
addon. This repository compares specific adapter, Node HTTP, `ws`, and
`socket.io` fixtures; it does not claim a universal server ranking. The
repository-only [benchmark reproduction index](https://github.com/lanteanio/svelte-adapter-uws/blob/dev/bench/README.md)
maps every retained measurement to its exact command and interpretation limit.

### HTTP: adapter-uws vs adapter-node

**Measured:** One local loopback sample with the trivial fixed-response fixtures
produced:

|                  | adapter-uws  | adapter-node | Multiplier |
| ---------------- | ------------ | ------------ | ---------- |
| **Static files** | 86,294 req/s | 5,174 req/s  | **16.7x**  |
| **SSR**          | 81,533 req/s | 34,427 req/s | **2.4x**   |

**Conditions:** 2026-08-02 development worktree; 100 connections, pipelining
10, 10 seconds, two runs averaged; Node 24.13.1 (not the pinned 22.23.2
baseline), npm 11.8.0, Windows 10.0.26200, AMD Ryzen 9 9950X3D. This is a
synthetic loopback saturation profile, not application or Internet latency.

**In the adapter repository**, run `node bench/run-compare.mjs` from a clean install and retain
its complete stdout. Compare only matched runs on one idle host.

### WebSocket: uWS vs socket.io vs ws

**Measured:** The same local session produced:

| Server                         | Messages delivered/s | vs adapter-uws |
| ------------------------------ | -------------------- | -------------- |
| **uWS native** (barebones)     | 3,454,683            | 1.22x          |
| **adapter-uws** (full handler) | 2,840,927            | baseline       |
| **ws** library                 | 129,595              | 21.9x lower    |
| **socket.io**                  | 136,676              | 20.8x lower    |

**Conditions:** 50 local clients, 10 senders, burst size 50, eight seconds, one
sample per server, with the same Node/OS/CPU session as the HTTP table. Fan-out
was 19.0x for bare uWS, 11.9x for the adapter, 0.3x for `ws`, and 0.4x for
`socket.io`, versus an expected 50x. The sender therefore outran complete
delivery in every row; these are saturated delivered-rate observations, not a
lossless capacity promise.

**In the adapter repository**, run `node bench/run-compare.mjs` and interpret delivered rate
together with fan-out.

### Where the overhead goes

The end-to-end comparison runner does not isolate causal percentages by layer,
so the old per-layer percentage table has been withdrawn. The implementation
still makes its costs inspectable: SSR constructs the Fetch `Request`, collects
headers, schedules body reads, and emits the response; the WebSocket path
discriminates control frames, validates topic/event names, builds envelopes,
and tracks connections. In an adapter checkout, use `node bench/run.mjs` for a matched local breakdown,
and use the deterministic I/O budgets above for merge-blocking operation counts.

**What we don't add:**

- No middleware chain (no Polka, no Express)
- No routing layer (uWS native routing + SvelteKit's router)
- No per-request stream allocation for static files (in-memory Buffer, not `fs.createReadStream`)
- No Node.js `http.IncomingMessage` shim (we construct `Request` directly from uWS)

### Internal optimizations

The adapter applies several allocation and caching strategies to stay off the GC's radar on the hot path:

- **Request state pooling** - SSR requests need a `{ aborted: false }` state object. Instead of allocating one per request, the adapter maintains a pool of up to 256 reusable state objects, reducing that allocation source under sustained load.
- **Envelope prefix cache** - `platform.publish()` and `platform.send()` wrap data in a `{"topic":"...","event":"...","data":...}` envelope. The worker caches up to 4,096 topic and event pairs. At capacity, it builds uncached prefixes on demand. Every 60 seconds a full cache releases half its entries, starting with the oldest event.

### Streamed response bodies

HEAD cancels the response body without pulling it and preserves only a declared
identity length. A client disconnect also cancels an unfinished body. The adapter
cancels rather than drains HEAD bodies because an event stream may never end.

A stream source must stop its timers and unsubscribe from producers in `cancel()`.
Enqueueing after cancellation throws inside the callback; an uncaught timer error
can terminate the server process. For example, an SSE route clears its interval:

```js run
// src/routes/events/+server.js
export function GET() {
  const encoder = new TextEncoder();
  let timer;
  const body = new ReadableStream({
    start(controller) {
      timer = setInterval(() => {
        controller.enqueue(encoder.encode('data: ping\n\n'));
      }, 1000);
    },
    cancel() {
      clearInterval(timer);
    }
  });
  return new Response(body, {
    headers: { 'Content-Type': 'text/event-stream' }
  });
}
```

### SSR request deduplication

When concurrent uncredentialed GETs arrive for the same page and its response declares itself public, one of them is dispatched to SvelteKit and the others reconstruct their own response from its buffered result. A response body is shared only once its source reaches EOF: a declared Content-Length does not by itself prove that a body has ended. This prevents redundant rendering work during traffic spikes, a common pattern when a post goes viral or a cron job hits a popular page at the same time as real users.

A response counts as public when its `Cache-Control` carries `public` or `s-maxage` and none of `private`, `no-store` or `no-cache` - the same statement that lets a CDN serve one copy to everyone. A request without a cookie is not thereby anonymous: a route can authorize on a header of its own (an API key, a scrape token), on the client address, or on server state, and nothing about the request tells the adapter so. A response that says nothing about caching is therefore not shared. SvelteKit marks its `__data.json` and remote-function answers `private, no-store` unless a `setHeaders` call or a `handle` hook replaces that. To let concurrent requests share the render of a page that is the same for every visitor, mark it in its `load`: `setHeaders({ 'cache-control': 'public, max-age=0' })` shares renders and asks browsers and CDNs to revalidate before they reuse a copy, and a longer `max-age` lets them reuse it. SvelteKit applies `setHeaders` to every response of that request, its error page and its `__data.json` included, so set `public` where the answer is the same for everyone, not in a layout or `handle` hook that also serves personalized routes.

Dedup is skipped for:

- Any request with a `Cookie`, `Authorization` or `Proxy-Authorization` header; with `Cache-Control: no-cache` / `no-store` or `Pragma: no-cache` (a browser's hard reload sends these); with `Range` or a precondition (`If-None-Match`, `If-Modified-Since`, `If-Range`, `If-Match`, `If-Unmodified-Since`); or with SvelteKit's `x-sveltekit-pathname` or `x-sveltekit-search`, which name the page a remote-function call runs for, or `x-sveltekit-error`, which answers an error with the static fallback page
- All methods other than GET; mutations reach the handler individually. HEAD and client disconnects follow the [stream cancellation contract](#streamed-response-bodies).
- Responses that are not public as above, partial answers (206), responses with a `Set-Cookie` or with a `Content-Encoding` the application chose, and responses with a `Vary` naming any request header other than `Accept-Encoding` and `Accept`
- Response bodies larger than 512 KB, decided before the body is held: a declared length past the cap streams at once, an undeclared body streams once it passes the cap. Both shared and direct responses encode string chunks as UTF-8 and preserve the exact bytes of ArrayBuffers and views; unsupported chunks cancel the source and fail the response. String bytes count toward the cap and qualify for the same compression as byte chunks. Ready finite bodies retain length framing and compression. A subsequent body read still pending after one event-loop check-phase allowance for the buffered prefix switches both shared and direct responses to streaming, sending a deferred page shell or SSE event without waiting for later data; these streams are not shared or compressed by the adapter. A body is framed by the `Content-Length` its response declares, on every lane and whether it streams or is in hand, so a download reports its size; a response without one, or with a `Transfer-Encoding` beside it, streams chunked, and a body the adapter compresses is framed by its coded length. For a native SSR response with `body === null`, the adapter sends `Content-Length: 0` for ordinary responses because no content was supplied. HEAD and 304 can report a declared representation length, and 204 omits it. A supplied body, including a stream that produces zero bytes, is checked against its declared length. A body that ends short of its declared length or runs past it ends the connection before that length completes, so the client sees a truncated answer and never more than the declared length less one byte, and the mismatch is reported once per SvelteKit route id (the request path when no route pattern matches) as [`ADAPTER-ERR-SSR-LENGTH`](docs/errors.md#adapter-err-ssr-length), starting over after 1024 distinct routes. A framed or large body's unsent part is read from the buffer the application enqueued as the socket drains, not copied first, so a producer must not reuse or change a buffer once it enqueued it (enqueue a fresh one, or a copy); a buffer detached before then fails the response, which closes the connection. Socket disconnects cancel the active response producer and release pending backpressure waits even after a POST body has arrived. SSR, authentication and admin relays discard upstream `Transfer-Encoding` because their writers choose the outgoing framing. When forwarding a decoded Node fetch body, use the [proxy response recipe](docs/proxy-responses.md) to remove stale encoding and length headers.

In-flight deduplication needs no adapter option; the response's own `Cache-Control` is the switch, per route. A request leads a render others may wait for only when a render of the same key and `Accept` gave a complete public answer, within the cap, in the last 30 seconds; otherwise it renders at once. At most 1024 keys of up to 2048 characters are remembered, each with up to four `Accept` values of up to 512 characters, and the key or value used least recently is dropped first, where a public answer and a request that leads on it both count as use; a longer key or `Accept` is not remembered, so its requests render at once. A page that is not public, or whose body streams or runs past the cap, therefore holds no request back; the first requests for a key not answered publicly lately render side by side; and a render that answers otherwise stops the waiting for that key and `Accept` until the next public answer, while other `Accept` values of the key keep sharing. Each key has at most one render per `Accept` that requests wait on, for up to four `Accept` values at once. A waiter has no separate render deadline. While its leader stays connected and the render is pending, elapsed time alone does not start a second render. For as long as that leader render remains pending and connected, every later matching GET for that key and `Accept` joins it regardless of the 30-second public window, with no cap on waiting connections, while a waiter whose own client disconnects is released at once. A route that depends on a slow upstream service can set a deadline on that call so the original render and its waiters receive an answer. When a leader's client goes away, the requests waiting on it are let go at once and one of them renders for the others; the departed render is neither shared nor remembered, since it may have seen its request's `signal` abort. Every uncredentialed GET is read up to the cap before it is written, whether it may share or not, so a shared render and an unshared one frame and compress a body alike. The leader and each waiter read the complete body from one adapter-owned buffer. Each response can finish or disconnect independently, and compression is negotiated per request. At most 500 requests render as leaders or read an answer into the sharing buffer at once; past that a request can still join a render for its key, and otherwise writes its answer as it streams. There is no opt-out header; a client that must reach the handler itself sends `Cache-Control: no-cache`.

**What the key covers:** method, origin (scheme, host and port) and the request target including its query string. A request joins a render in flight only when it sent the same `Accept` header as the request that started it, since SvelteKit uses that header to choose between a page and an endpoint and between an HTML and a JSON error body; with any other `Accept` it renders at once. A public response must be the same for every request with the same key and `Accept`: if it depends on another request header (`Accept-Language` included, which SvelteKit passes on to a page's server-side `fetch` calls), list that header in `Vary`, which stops sharing; if it depends on the client address or on per-request server state, it is not public, so do not mark it `public`.

**Measured:** In three 200-request bursts with a 5 ms synthetic render delay,
the no-dedup fixture averaged 200 render calls and the dedup fixture averaged
2.0, a 100x reduction in render calls.

**Conditions:** Anonymous same-key concurrent GET requests, no personalization
headers, bufferable public response, the page rendered once before each burst so
a public answer is on record; sampled on 2026-11-30 with Node 24.22.3 on Linux
(Debian 13, x86-64) on eight dedicated cores. Render calls are a deterministic work
count; the ratio is not an end-user latency or memory measurement.

**In the adapter repository**, run `node bench/run-dedup.mjs`; keep the request count, delay,
round count, and full output with the result.

### The bottom line

The bounded samples above show this adapter ahead of the compared adapter-node,
`ws`, and `socket.io` fixtures on this host, while also showing measurable space
between the adapter and bare uWS. They do not establish a universal ranking,
zero overhead, or an application-level result. Application code, payloads,
network shape, backpressure, Node/native versions, and hardware can change the
ordering and the magnitude; rerun the matched profile that resembles your
deployment.

Run these benchmarks from the root of an adapter checkout. Use the
[benchmark reproduction index](https://github.com/lanteanio/svelte-adapter-uws/blob/dev/bench/README.md)
for the complete profile catalog and the environment record required when
citing a result:

```bash
npm install  # installs uWebSockets.js, autocannon, etc.
node bench/run.mjs          # adapter overhead breakdown
node bench/run-compare.mjs  # full comparison vs adapter-node + socket.io
node bench/run-dedup.mjs    # SSR dedup render-call reduction
```

---

**Examples**

## Full example: real-time todo list

Use the [WebSocket build and run steps](#step-4-publish-from-the-server) to start this example locally.

**vite.config.js**

```js
import adapter from "svelte-adapter-uws";
import { sveltekit } from "@sveltejs/kit/vite";
import uws from "svelte-adapter-uws/vite";

export default {
  plugins: [
    sveltekit({
      adapter: adapter({
        websocket: true,
      }),
    }),
    uws(),
  ],
};
```

**src/routes/todos/+page.server.js**

```js
import { db } from "#lib/server/db.js";

export async function load() {
  return { todos: await db.getTodos() };
}

export const actions = {
  create: async ({ request, platform }) => {
    const text = (await request.formData()).get("text");
    const todo = await db.createTodo(text);
    platform.topic("todos").created(todo);
  },

  toggle: async ({ request, platform }) => {
    const id = (await request.formData()).get("id");
    const todo = await db.toggleTodo(id);
    platform.topic("todos").updated(todo);
  },

  delete: async ({ request, platform }) => {
    const id = (await request.formData()).get("id");
    await db.deleteTodo(id);
    platform.topic("todos").deleted({ id });
  },
};
```

**src/routes/todos/+page.svelte**

```svelte
<script>
  import { crud, status } from 'svelte-adapter-uws/client';

  let { data } = $props();
  const todos = crud('todos', data.todos);
</script>

{#if $status === 'open'}
  <span>Live</span>
{/if}

<form method="POST" action="?/create">
  <input name="text" placeholder="New todo..." />
  <button>Add</button>
</form>

<ul>
  {#each $todos as todo (todo.id)}
    <li>
      <form method="POST" action="?/toggle">
        <input type="hidden" name="id" value={todo.id} />
        <button>{todo.done ? 'Undo' : 'Done'}</button>
      </form>
      <span class:done={todo.done}>{todo.text}</span>
      <form method="POST" action="?/delete">
        <input type="hidden" name="id" value={todo.id} />
        <button>Delete</button>
      </form>
    </li>
  {/each}
</ul>
```

Open the page in two browser tabs. Create, toggle, or delete a todo in one tab - it appears in the other tab instantly.

---

**Help**

## Troubleshooting

Start with the [searchable error reference](./docs/errors.md) when you have a
literal code, event name, or message prefix. Its stable IDs map the text to the
cause, recovery action, and owning runtime source without relying on line
numbers.

### Reading fatal, degraded, and recovered diagnostics

Operational failures use one package-attributed line followed by a versioned JSON event:
`[lantean/diagnostic source=svelte-adapter-uws component=<component> event=<event> severity=<severity>] event: problem; effect; recovery; action {"schemaVersion":1,...}`.
The event carries `source`, `severity`, `level`, `event`, `component`, and `attributes` containing
`effect`, `recovery`, `action`, `willRetry`, `host`, `port`, and bounded
`error` fields.

- `runtime.listen.failed` is `fatal`: the process never becomes ready, does not
  retry the bind, and exits with status 1. Resolve the address, permission, or
  port conflict before restarting it.
- `vite.handler.load-failed` and `vite.handler.reload-failed` are degraded
  `error` events. Vite keeps HTTP running. After a reload failure, existing
  WebSocket connections retain the previous handler; after either failure,
  new WebSocket upgrades receive HTTP 500. Fix the module error and save; the
  next handler-graph update retries without a dev-server restart.
- `vite.handler.recovered` is `info`: new upgrades use the current handler and
  `willRetry` returns to `false`. No operator action is required, although a
  client that did not retry its earlier HTTP 500 must reconnect.

### "WebSocket works in production but not in dev"

You need the Vite plugin. Without it, there's no WebSocket server running during `npm run dev`.

**vite.config.ts**

```ts
import adapter from "svelte-adapter-uws";
import { sveltekit } from "@sveltejs/kit/vite";
import uws from "svelte-adapter-uws/vite";

export default {
  plugins: [sveltekit({ adapter: adapter({ websocket: true }) }), uws()],
};
```

Also make sure `ws` is installed:

```bash
npm install -D ws
```

### "Cannot read properties of undefined (reading 'publish')"

This means `event.platform` is `undefined`. Two possible causes:

**Cause 1: Missing Vite plugin in dev mode**

Same fix as above - add `uws()` to your `vite.config.js`.

**Cause 2: Calling `platform` on the client side**

`event.platform` only exists on the server. If you're calling it in a `+page.svelte` or `+layout.svelte` file, move that code to `+page.server.js` or `+server.js`.

```js
// WRONG - +page.svelte (client-side)
platform.publish("todos", "created", todo);

// RIGHT - +page.server.js (server-side)
export const actions = {
  create: async ({ platform }) => {
    platform.publish("todos", "created", todo);
  },
};
```

### "WebSocket connects but immediately disconnects (and keeps reconnecting)"

Your `upgrade` handler is returning `false`, which rejects the connection with 401. The client store's auto-reconnect then tries again, gets rejected again, and so on.

**To debug**, enable debug mode on the client:

```js run
import { connect } from "svelte-adapter-uws/client";
connect({ debug: true });
```

Then check the browser's Network tab -> WS tab. You'll see the upgrade request and its 401 response.

**Common causes:**

- The session cookie isn't being set (check your login action)
- The cookie name doesn't match (`cookies.session` vs `cookies.session_id`)
- The session expired or is invalid
- `sameSite: 'strict'` can block cookies on cross-origin navigations - try `'lax'` if you're redirecting from an external site

**To stop the retry loop when credentials are permanently invalid**, close the WebSocket with a terminal close code from inside your `open` or `message` handler. The client will not reconnect on these codes:

| Code   | Meaning                     |
| ------ | --------------------------- |
| `1008` | Policy Violation (standard) |
| `4401` | Unauthorized (custom)       |
| `4403` | Forbidden (custom)          |

```js run
// src/hooks.ws.js
export async function open(ws, { platform }) {
  const userData = ws.getUserData();
  if (!userData.userId) {
    ws.end(4401, "Unauthorized"); // client will not retry
    return;
  }
}
```

When the server closes with code `4429`, the client treats it as a rate limit signal and backs off more aggressively before retrying.

### "WebSocket doesn't work with `npm run preview`"

SvelteKit's preview server does not handle WebSocket upgrades. Run the built server locally with its browser origin pinned.

```bash
npm run build
ORIGIN=http://localhost:3000 node build
```

### "Could not load uWebSockets.js"

Check that GitHub is reachable and optional dependencies are enabled.
Reinstall the upstream release with your [package manager](docs/native-security.md#package-managers).
Build and startup errors include the Node version, ABI, OS, CPU and original
native loader cause. If the build succeeded on a different host, run the
preflight command on the deployment host to check its binary and libc.

**On Windows:** The published native binary supports x64, not arm64. Changing
compiler tooling cannot add a missing prebuilt target.

**On Linux:** Use x64 or arm64 with glibc >= 2.38. Alpine/musl is unsupported,
and installing a compiler does not provide a fallback binary.

**On Docker:** Use `node:22-trixie-slim` or another image with glibc >= 2.38.
The HTTPS archive needs no Git client.

```dockerfile
FROM node:22-trixie-slim
```

### "I can't see what's happening with WebSocket messages"

Turn on debug mode. It logs every WebSocket event to the browser console:

```svelte
<script>
  import { connect } from 'svelte-adapter-uws/client';

  // Call this once, anywhere - it's a singleton
  connect({ debug: true });
</script>
```

You'll see output like:

```
[ws] connected
[ws] subscribe -> todos
[ws] <- todos created {"id":1,"text":"Buy milk"}
[ws] disconnected
[ws] resubscribe -> todos
```

### "Messages are arriving but my store isn't updating"

Make sure the topic names match exactly between server and client:

<!-- doc-code: fragment reason="deliberate wrong-usage contrast; redeclares the same binding" -->
```js
// Server
platform.publish("todos", "created", todo); // topic: 'todos'

// Client - must match exactly
const todos = on("todos"); // 'todos' - correct
const todos = on("Todos"); // 'Todos' - WRONG, case sensitive
const todos = on("todo"); // 'todo'  - WRONG, singular vs plural
```

### "How do I see what the message envelope looks like?"

Every message sent through `platform.publish()` or `platform.topic().created()` arrives as JSON with this shape. The envelope is constructed with string concatenation for speed, but `topic` and `event` are validated first - if either contains a quote, backslash, control character or unpaired surrogate, the call throws instead of producing malformed JSON or a frame that is not UTF-8:

```json
{
  "topic": "todos",
  "event": "created",
  "data": { "id": 1, "text": "Buy milk", "done": false },
  "seq": 42
}
```

The `seq` field is a monotonic per-topic sequence number stamped by default on `platform.publish()` in a single-worker built server and `createTestServer`. The Vite development plugin leaves application publish envelopes unsequenced. The first publish to a topic sends `seq: 1`, the next `seq: 2`, and so on; each topic has its own counter. Reconnecting clients can use the seq to detect dropped frames and resume from where they left off. Pass `{ seq: false }` to skip stamping when you don't care about gap detection or when topic cardinality is unbounded:

```js
// Standard single-worker publish - seq stamped automatically
platform.publish("chat", "message", msg);

// Opt out for ephemeral or high-cardinality topics
platform.publish(`cursor:${userId}`, "move", pos, { seq: false });
```

> **Clustering:** a multi-worker runtime refuses the implicit worker-local counter and refuses numeric seqs carried by the built-in multi-origin relay. Use `{ seq: false }` for volatile events. For recoverable events, allocate a positive seq in one external ordered source: the fan-out code publishes locally on every process with `{ seq, relay: false }`, while a caller publishing through a fan-out wrapper passes only `{ seq }`.

The client store parses this automatically. When you use `on('todos')`, the store value is:

```json
{ "topic": "todos", "event": "created", "data": { "id": 1, "text": "Buy milk", "done": false }, "seq": 42 }
```

When you use `on('todos', 'created')`, you get the payload wrapped in `{ data }`:

```json
{ "data": { "id": 1, "text": "Buy milk", "done": false } }
```

### "WebSocket works locally but not behind nginx/Caddy"

Your reverse proxy needs to forward WebSocket upgrade requests. The uWS server expects HTTP/1.1. Its parser rejects HTTP/1.0 before routing (`400 Bad Request` on uWebSockets.js v20.70.0 and newer, `505 HTTP Version Not Supported` on v20.69.0). Set `proxy_http_version 1.1` for both the app and WebSocket locations, including on [nginx versions before 1.29.7](https://nginx.org/en/docs/http/ngx_http_proxy_module.html#proxy_http_version), which defaulted to HTTP/1.0 upstream. Here's a complete nginx config that handles both:

```nginx
server {
    listen 443 ssl;
    server_name example.com;

    ssl_certificate /path/to/cert.pem;
    ssl_certificate_key /path/to/key.pem;

    # WebSocket - an exact match wins over the catch-all prefix
    location = /ws {
        proxy_pass http://localhost:3000;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }

    # Everything else - your SvelteKit app
    location / {
        proxy_pass http://localhost:3000;
        proxy_http_version 1.1;
        proxy_set_header Connection "";
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
```

Then run your app with:

```bash
PROTOCOL_HEADER=x-forwarded-proto HOST_HEADER=host ADDRESS_HEADER=x-forwarded-for node build
```

For Caddy, it just works - Caddy proxies WebSocket upgrades automatically, no special config needed:

```
example.com {
    reverse_proxy localhost:3000
}
```

### "I want to use a different WebSocket path"

Set it in both the adapter config and the client. The adapter call is the one
you passed to `sveltekit(...)` in `vite.config.ts` (or, on SvelteKit 2.61 and
earlier, the one under `kit.adapter` in `svelte.config.js`):

```js
adapter({
  websocket: {
    path: "/my-ws",
  },
});
```

**Client**

```js run
import { connect } from "svelte-adapter-uws/client";
connect({ path: "/my-ws" });
```

Or if you're using `on()` directly (which auto-connects), call `connect()` first:

```svelte
<script>
  import { connect, on } from 'svelte-adapter-uws/client';

  // Set the path before any on() calls
  connect({ path: '/my-ws' });

  const todos = on('todos');
</script>
```

---

## Testing

### Test harness for WebSocket handlers

The `svelte-adapter-uws/testing` entry point provides `createTestServer()` for integration-testing your `hooks.ws` handlers against a real uWebSockets.js server. Its `TestWebSocketHandler` callbacks expose clock, RNG, HLC and connection request IDs; `server.platform`, `init` and `shutdown` have no request ID. The harness runs no pressure sampler, so `onPressure` and `onPublishRate` are absent: exercise those subscriptions in the built runtime. `isWarmupRequest()` returns `false` because this server does not render warmup requests:

```js
import { createTestServer } from "svelte-adapter-uws/testing";
import { WebSocket } from "ws";
import { describe, it, expect, afterEach } from "vitest";
import * as myHandler from "../src/hooks.ws.js";

let server;
afterEach(() => server?.close());

it("rejects unauthenticated upgrades", async () => {
  server = await createTestServer({ handler: myHandler });

  const ws = new WebSocket(server.wsUrl);
  const code = await new Promise((resolve) => {
    ws.on("unexpected-response", (_, res) => resolve(res.statusCode));
    ws.on("open", () => resolve("open"));
  });
  expect(code).toBe(401);
});

it("publishes to subscribers", async () => {
  server = await createTestServer({ handler: myHandler });

  const ws = new WebSocket(server.wsUrl, {
    headers: { cookie: "session=valid-token" },
  });
  await new Promise((r) => ws.on("open", r));

  ws.send(JSON.stringify({ type: "subscribe", topic: "todos" }));
  await new Promise((r) => setTimeout(r, 10));

  const msg = new Promise((r) =>
    ws.on("message", (d) => r(JSON.parse(d.toString()))),
  );
  server.platform.publish("todos", "created", { id: 1 });
  expect(await msg).toMatchObject({ topic: "todos", event: "created" });

  ws.close();
});
```

The test server starts on a random port (typically in ~2ms), uses the same subscribe/unsubscribe protocol as production, and exposes the full Platform API (`publish`, `send`, `sendTo`, `topic`, `connections`, `subscribers`, `assertions`).

#### `createTestServer` options

```js
server = await createTestServer({
  handler: myHandler,
  // Mirrors websocket.upgradeAdmission; pass it to test the same
  // behaviour your production app gets.
  upgradeAdmission: {
    maxConcurrent: 100,
    maxConnections: 5000,
    perTickBudget: 16,
    maxDeferred: 256,
  },
  // Other top-level production-equivalents available:
  // maxPayloadLength, idleTimeout, maxTopicSeqEntries,
  // authorizeWireSubscribe, allowSystemTopicSubscribe, allowNonAsciiTopics,
  // messageAdmission, egress, protection, metrics, reconnectDispersalMs
});
```

`createTestServer` warns about unknown options and hook names. For example, `upgradeAdmission.maxConections` leaves the connection limit unset. The warning suggests `upgradeAdmission.maxConnections`. You can pass production WebSocket settings for validation even when the harness ignores them. Use `wsPath` to change the test endpoint. The production `path` option has no effect here.

Supply functions for `primaryInit` and your handler hooks. Invalid static hooks and ports reject startup before the listener opens. A `message` hook supplied through a getter or proxy is resolved when each connection opens. Use an integer port from 0 to 65535. The default `0` lets the system choose a free port. Bind errors include the requested address and port, with the underlying error in `cause` when available.

`close()` fires your `shutdown` hook with the same `{ platform, reason, signal, deadline }` production passes, under the same `SHUTDOWN_TIMEOUT` budget (seconds, default 30, `0` = no budget), so a hook that gives up cleanly on `signal` - or one that wedges - behaves here the way it will in the deployment. `/readyz` answers `503 starting` while your `init` hook runs, exactly as a real instance does. Two differences worth knowing rather than discovering: the harness reads `SHUTDOWN_TIMEOUT` without the `ENV_PREFIX` your deployment may apply, and it has no in-flight request drain and no `sveltekit:shutdown` phase for the budget to cover - here the budget bounds the hook only.

`upgradeAdmission` is the same `{ maxConcurrent, maxConnections, perTickBudget, maxDeferred }` shape the production handler accepts via `adapter({ websocket: { upgradeAdmission: ... } })`. Passing it to `createTestServer` lets you assert handshake, live-socket, and pacing-queue shedding (503 responses on the upgrade path) end-to-end without booting a full SvelteKit app. `protection` and `metrics` mirror the production options the same way: the harness emits `upgrade_admitted_total`, `upgrade_rejected_total{reason}` at the branches it mirrors (`siege`, `over_capacity`, `connection_capacity`, `cursor_lane`, `deferred_overflow`, `auth_rejected`, `hook_error`, `duplicate_header`, `ambiguous_framing`, `malformed_handshake`), the three `upgrade_deferred_*` signals, live `upgrade_inflight`, the configured limits `upgrade_max_concurrent` and `upgrade_per_tick_budget`, the saturation and recovery signals described below, and `ws_connection_headroom` when `maxConnections` is enabled. The other sampled gauges and the `ip_rate_limit` / `bad_origin` / `auth_timeout` reasons are production-only - the harness runs no pressure sampler, no per-IP limiter, no origin check, and no upgrade timeout.

After an `over_capacity` refusal, `upgrade_admission_saturated` stays at 1 until the next in-flight slot opens. That transition increments `upgrade_admission_recoveries_total` once, even if many upgrades were refused. These metrics track the concurrent handshake limit only. A worker can still refuse connections for other reasons.

#### Curated helper re-exports from `svelte-adapter-uws/testing`

Downstream test code (extensions, app-side integration tests, custom transport bridges) often needs to assert on the same wire shapes the production runtime produces. The `testing` entry point re-exports a curated set of pure helpers and userData slot constants so you don't redeclare helpers that would drift over time:

```js run
import {
  createTestServer,
  // wire-protocol helpers
  esc,
  completeEnvelope,
  wrapBatchEnvelope,
  isValidWireTopic,
  createScopedTopic,
  // behaviour helpers
  collapseByCoalesceKey,
  resolveRequestId,
  createChaosState,
  // per-connection userData slot constants (use as Symbol keys on userData)
  WS_SUBSCRIPTIONS,
  WS_COALESCED,
  WS_SESSION_ID,
  WS_PENDING_REQUESTS,
  WS_STATS,
  WS_PLATFORM,
  WS_CAPS,
} from "svelte-adapter-uws/testing";
```

Production-internal plumbing (mime lookup, byte parsing, cookie split, write-chunk backpressure, sampler internals, upgrade admission factory, origin allowlist matcher) is deliberately NOT re-exported so the test surface can stay stable while production hot paths remain free to refactor.

#### Chaos / fault-injection

The test platform also carries `__chaos(cfg)` for simulating broken-network conditions. Use it to verify that protocol code (subscribe acks, session resume, sendCoalesced, request/reply) recovers from message loss and slow consumers without changing the test fixture's hooks.

```js
// Verify the client store's reconnect path delivers buffered seqs
// after a 30% packet-loss episode.
server.platform.__chaos({ scenario: "drop-outbound", dropRate: 0.3 });
for (let i = 0; i < 100; i++) {
  server.platform.publish("feed", "tick", { i });
}
await new Promise((r) => setTimeout(r, 200));
server.platform.__chaos(null); // back to normal delivery

// The client received some subset of the 100 ticks; on reconnect,
// the resume protocol should fill the gap.
```

```js
// Stretch the wire by 50ms per frame to exercise sendCoalesced
// drop semantics under backpressure.
server.platform.__chaos({ scenario: "slow-drain", delayMs: 50 });
```

```js
// Reorder publishes within a 50ms jitter window: each frame waits
// an independently-random delay before reaching subscribers.
// Adjacent frames can arrive out of order, exercising seq-gap
// detection and idempotency-key handling.
server.platform.__chaos({ scenario: "ipc-reorder", maxJitterMs: 50 });
```

```js
// Simulate a worker process restart: close all live WebSocket
// connections with a clean close frame. The server stays up and
// keeps accepting new connections, so the test can immediately
// observe the client's reconnect + resume behavior.
server.platform.__chaos({ scenario: "worker-flap" });
// Or with a custom close code / reason:
server.platform.__chaos({
  scenario: "worker-flap",
  code: 4001,
  reason: "maintenance",
});
```

**Continuous scenarios** (consulted on every outbound frame):

- **`drop-outbound`** - discards outbound frames before they reach the wire with the configured `dropRate` (a probability in `[0, 1]`). Affects every server-to-client frame: `platform.publish`, `platform.send`, `platform.sendTo`, `platform.request`, the welcome envelope, subscribe acks, and the resumed ack.
- **`slow-drain`** - defers outbound frames by `delayMs` milliseconds via `setTimeout`. Order is preserved per call site (every frame waits the same delay).
- **`ipc-reorder`** - defers each outbound frame by an independently-random delay in `[0, maxJitterMs)`. Adjacent frames can arrive out of order, simulating cross-worker relay reordering or queue jitter. `maxJitterMs` is capped at `60_000`.

**One-shot trigger** (does NOT change continuous chaos state):

- **`worker-flap`** - closes every currently-live WebSocket connection with a clean close frame. Defaults to `code: 1012` ("server restart") and `reason: 'worker restart'`; both are configurable, under the same rule as `ws.end()`, so a code the wire cannot carry throws before any connection is closed. The server stays up and accepts new connections; an active continuous scenario (e.g. `drop-outbound`) survives the flap and applies to subsequent frames. Use to verify clients reconnect, present their resume token, and your `resume` hook fills the gap correctly.

Pass `null` (or call `__chaos()` with no argument) to clear the active continuous scenario; the harness returns to its zero-overhead fast paths. While a scenario is active, `platform.publish` switches from uWS's C++ TopicTree fan-out to a JS-side fanout so the chaos state can intercept per recipient.

> Note: `__chaos` lives on the test platform only. The production runtime does not ship the harness; chaos belongs in test files, not user code.

##### Scope: WS-frame outbound only

`__chaos` is a WebSocket-frame outbound chokepoint - it intercepts what the test harness sends to its connected WS clients, and only that. Transport-level traffic to anything else you've wired up alongside the adapter (an ioredis client for cross-instance pub/sub, a `pg` connection for `LISTEN/NOTIFY`, a NATS subscription, a custom HTTP backend) does NOT pass through `sendOutboundT` and is untouched by the harness.

This is intentional: each layer's chaos surface stays cohesive with what that layer actually owns. The adapter knows its WS wire and ships chaos for that. Each backend / extension knows its own wire and is the right place to wrap that wire's client.

##### Wrap your own transport for cross-wire chaos

For cross-wire fault injection, the `createChaosState` factory re-exported from `svelte-adapter-uws/testing` is the same primitive `__chaos` uses internally. Wrap any transport client with it and you get the same `__chaos({ scenario, dropRate, delayMs })` ergonomic, scoped to that client. The pattern is one helper:

```js
import { createChaosState } from "svelte-adapter-uws/testing";

// Wrap any transport client (ioredis, pg, NATS, fetch, ...) so its
// outbound calls become chaos-controllable from test code. Same shape
// as __chaos on the test platform, scoped to this one client.
function makeChaosClient(client, methodName = "publish") {
  const chaos = createChaosState();
  const original = client[methodName].bind(client);

  return new Proxy(client, {
    get(target, prop, receiver) {
      if (prop === "__chaos") return (cfg) => chaos.set(cfg);
      if (prop !== methodName) return Reflect.get(target, prop, receiver);
      return async (...args) => {
        if (chaos.shouldDropOutbound()) return 0;
        const delay = chaos.getDelayMs();
        if (delay > 0) await new Promise((r) => setTimeout(r, delay));
        return original(...args);
      };
    },
  });
}

// Test:
const redis = makeChaosClient(realRedisClient, "publish");
redis.__chaos({ scenario: "drop-outbound", dropRate: 0.3 });
// ... drive the system, assert it tolerates 30% Redis publish loss ...
redis.__chaos(null);
```

Composes across transports: `makeChaosClient(pgClient, 'query')`, `makeChaosClient(natsClient, 'publish')`, etc. Zero new adapter surface; downstream extensions that need cross-wire fault injection own their own wrappers.

### Deterministic simulation

`createTestServer` runs your handler against a real server with real timing. When you need to reproduce a rare interleaving exactly - a drop that only matters when it races a subscribe, an ordering that only breaks under reorder - reach for `svelte-adapter-uws/sim`. It drives the **same** wire dispatch over an in-memory server under a virtual clock and a seeded fault model, so a seed reproduces a run bit-for-bit: a seed plus a commit is the entire bug report.

```js run
import { runSim, replaySim } from "svelte-adapter-uws/sim";

const result = await runSim({
  seed: "my-seed",
  clients: 4,
  topics: ["room"],
  faults: { drop: 0.2, reorder: 0.6, maxJitterMs: 30 },
  handler: {
    subscribe(ws, topic) {
      return topic.startsWith("admin:") ? "FORBIDDEN" : null;
    },
  },
});

result.invariantViolations; // [] when bookkeeping stayed sound under the faults
result.clientFrames; // each client's decoded frames, in delivery order

// Re-run the exact same seed and assert the outcome reproduces bit-for-bit.
const replay = await replaySim(result);
replay.reproduced; // true
```

The scheduler models the event loop's microtask -> timers -> check phase boundary, so a `setTimeout(0)` lands in a later timers phase rather than collapsing into the microtask drain - the publish/relay coalescers batch exactly as they do in production. A seeded PRNG backs every clock, RNG, UUID, and timer, and the fault engine applies `drop` / `delayMs` / `reorder` / `duplicate` / `corrupt` per wire frame. Pass a `scenario(api, { clients, topics })` function to script your own client traffic, or omit it for the default connect/subscribe/publish exercise. `runSimMany({ seeds, base })` sweeps a range of seeds. For recipient delivery-authorization queue conformance ([protocol conformance](./docs/protocol-conformance.md#recipient-delivery-queue-conformance)), `createDeliveryQueueModel`, `runDeliveryConformanceTrace`, `exploreDeliveryConformance`, and `DELIVERY_CONFORMANCE_SCHEMA_VERSION` run the independent bounded reference model, versioned trace vectors, 10 per-step invariants, and delta-minimizing seeded explorer. It is dev/test infrastructure - no new runtime dependency.

#### Seed swarm

`runSimSwarm` runs many seeds and reports pass/fail with an exact reproduce key - the failing seed string is the entire local reproduce command. It owns no wall clock and reads no environment, so it stays deterministic; supply the seed range and let a CI runner stamp the wall-clock metadata.

```js run
import { runSimSwarm } from "svelte-adapter-uws/sim";

const { summary } = await runSimSwarm({
  count: 500, // 500 consecutive integer seeds...
  startSeed: 1, // ...from seed 1 (or pass an explicit `seeds` list)
  faultMode: "random", // fault a per-seed seeded subset (off | on | random)
  faultProfile: { drop: 0.25, reorder: 0.5, maxJitterMs: 30 },
  checkRatio: 0.05, // replay 5% of seeds and assert they reproduce
});

summary.ok; // false if any seed failed or a re-check did not reproduce
summary.firstFailingSeed; // e.g. '237' - reproduce with runSim({ seed: '237' })
summary.failingSeeds; // every failing seed
```

`faultMode` sets how fault injection is applied across the swarm: `'off'` runs each seed unfaulted, `'on'` layers `faultProfile` on every run, and `'random'` flips a per-seed seeded coin (`faultProbability`, default `0.25`) so one swarm covers both quiet and chaotic interleavings reproducibly. `checkRatio` re-runs a deterministically-chosen fraction through `replaySim` so a determinism regression fails the swarm distinctly from an invariant violation. Each run also carries an 8-hex-char structural `fingerprint`: if it ever changes for a fixed seed, determinism has regressed.

Run `npm run sim:swarm` from a checkout of the adapter repository. The runner is absent from the published package. It reads the swarm config from the environment, stamps wall-clock metadata, writes a result JSON, and exits non-zero on any failure - the shape a scheduled CI job runs. The recorded `gitCommit` defaults to the checkout's `HEAD`, since a seed reproduces a run only alongside the revision it ran against; set `GIT_COMMIT` to override it, which is what a detached or synthesised CI checkout should do:

```sh
DST_COUNT=1000 DST_FAULTS=random DST_CHECK_RATIO=0.05 \
  npm run sim:swarm        # writes sim-swarm-result.json; exit 1 on a failing seed
```

#### Golden-set regression gate

The swarm proves each seed reproduces _itself_, but a code change that deterministically alters sim behavior still reproduces the new behavior - so the swarm passes it unnoticed. The golden gate pins the fingerprints to a committed baseline. `buildSimGoldens` projects a swarm result into a corpus (per-seed `{ seed, weight, fingerprint, digest }` plus the swarm config the fingerprints are only comparable under); `checkSimGoldens` re-runs those seeds and fails when the weighted sum of drifted fingerprints exceeds a budget (default `0` - any drift on a weighted seed fails).

```js run
import {
  runSimSwarm,
  buildSimGoldens,
  checkSimGoldens,
} from "svelte-adapter-uws/sim";

// Bless a corpus from a clean swarm (a runner does this on --update):
const swarm = await runSimSwarm({ seeds: ["1", "2", "3"], checkRatio: 1 });
const corpus = buildSimGoldens(swarm, { swarm: { faultMode: "off" } });

// Later, gate HEAD against it:
const report = checkSimGoldens(
  corpus,
  await runSimSwarm({ seeds: ["1", "2", "3"] }),
);
report.ok; // false if any weighted seed's fingerprint drifted
report.drifts; // [{ seed, weight, kind: 'changed'|'missing', golden, actual }], weight-desc
```

A per-seed `weight` sets how much its drift counts against `maxDriftWeight`; `weight: 0` is a watch-list seed (drift is reported but never gates). Run these commands from a checkout of the adapter repository. The published package omits both the runner and the committed corpus in `test/dst-goldens/`.

```sh
npm run sim:golden               # verify HEAD against test/dst-goldens/*.json; exit 1 on drift
npm run sim:golden -- --update   # regenerate + bless (refuses a broken or nondeterministic swarm)
```

An intentional behavior change is blessed by re-running `--update` and committing the corpus diff - the reviewable record of exactly what moved.

#### Building blocks for custom harnesses

`runSim` is itself composed from exported primitives, so a downstream package can assemble its own deterministic harness - for example, drive `createTestServer` over the in-memory server on the same virtual clock - without the checkout scripts:

| Export | What it is and when to reach for it |
| --- | --- |
| `createSeededRng(seed)` | The seeded PRNG behind every sim decision: `float()`, `u32()`, `int(n)`, `bytes(n)`, `uuid()`. Reach for it to derive reproducible values inside a custom scenario. |
| `createScheduler({ startEpoch, tz })` | The virtual-clock scheduler that drives event-loop rounds (microtasks, then timers, then setImmediate) so batching behaves as in production. `run(maxRounds)` drives rounds until idle, `now()` reads the virtual clock, `pending()` counts refed callbacks, and `buildEnv(rng)` produces the runtime-seam env. |
| `createFaultEngine({ rng, faults })` | The seeded per-frame fault model: `plan(payload)` maps one outbound frame to its deliveries (possibly dropped, delayed, duplicated, or corrupted); `active` reports whether any fault is configured. |
| `createInMemoryApp({ scheduler, faultEngine, port })` | The in-memory uWS-shaped server: `ws`, `get`, `publish`, `numSubscribers`, `listen`, plus the sim-only `connect()` that returns a scripted client facade. |
| `createInMemoryUwsHelpers(app)` | The uWS helper bundle (`App`, `SSLApp`, socket helpers, compressor flags) `createTestServer` needs alongside the in-memory app. |
| `setRuntimeEnv(env, { force: true })` / `resetRuntimeEnv()` | Install / restore the runtime seam (clock, RNG, timers) the adapter runtime reads. Always restore in a `finally`. |
| `resetProcessEpoch()` | Re-latch the per-process generation token from the (seeded) RNG so subscribe/resume acks reproduce bit-for-bit across runs. The token is opaque - equality-only, never a timestamp. |
| `DEFAULT_SEED` / `FIXED_EPOCH` | The seed and virtual start epoch a run falls back to when `seed` / `startEpoch` are omitted. |

```js run
import {
  createSeededRng,
  createScheduler,
  createFaultEngine,
  createInMemoryApp,
  setRuntimeEnv,
  resetRuntimeEnv,
  resetProcessEpoch,
  DEFAULT_SEED,
  FIXED_EPOCH,
} from "svelte-adapter-uws/sim";

const rng = createSeededRng(DEFAULT_SEED);
const scheduler = createScheduler({ startEpoch: FIXED_EPOCH });
const faultEngine = createFaultEngine({ rng, faults: { drop: 0.1 } });
const app = createInMemoryApp({ scheduler, faultEngine });

// A raw uWS-shaped behavior, driven under the virtual clock.
app.ws("/ws", {
  open(ws) {
    ws.subscribe("room");
    ws.send("welcome");
  },
});

setRuntimeEnv(scheduler.buildEnv(rng), { force: true });
resetProcessEpoch();
try {
  const client = app.connect();
  await scheduler.run(10); // settle the synthesized upgrade + open
  app.publish("room", "tick");
  await scheduler.run(100); // deliver through the fault-gated channel
  client.texts(); // ["welcome", "tick"] minus any seeded drops
} finally {
  resetRuntimeEnv();
  resetProcessEpoch();
}
```

### Resource-leak harness

`svelte-adapter-uws/sim` also ships a reusable leak detector. Its core is a pure, deterministic trend kernel: give `detectGrowth` a numeric series (successive samples of some bookkeeping size) and it votes four ways - least-squares **slope**, total **delta**, **monotonic fraction**, and the fit's **r-squared** (`minRSquared`, off by default) - so a flat or sawtooth series is never mistaken for a leak, only a sustained climb is. For resident-memory lanes, `LEAK_LANE_THRESHOLDS` supplies the shared window, sample, growth and retention limits; `judgeLeakLane(measurements)` reports failures and measurement health, and `judgeLeakLaneSelfCheck(verdict)` requires a planted leak to trip the growth gate itself. A usable clean verdict has no `failures` and no `health` entries.

```js
import {
  createResourceTracker,
  structuralResourceProbes,
  assertNoResourceGrowth,
} from "svelte-adapter-uws/sim";

// Trend the live sizes of your own registries across a churn workload.
const tracker = createResourceTracker(
  structuralResourceProbes({ mySubs, myRooms }),
);
for (const _ of cycles) {
  churn();
  tracker.sample();
}
assertNoResourceGrowth(tracker); // throws LeakError (with .leaks) if any series climbs
```

In the simulator, pass `leakProbe: true` to sample the server's structural sizes each step; the result carries a per-series `resourceGrowth`, and because the samples are structural (Map/Set sizes only) it stays inside the determinism gate - `replaySim` reproduces it bit-for-bit. The bundled `churnScenario` (open+subscribe+publish+close cycles) is a ready workload: a healthy close path sheds every entry, so a clean run reports zero leaks and a regression that retains per-connection state surfaces as a climbing series.

```js run
import { runSim, churnScenario } from "svelte-adapter-uws/sim";

const r = await runSim({
  scenario: churnScenario,
  leakProbe: true,
  clients: 4,
});
r.resourceGrowth.every((s) => !s.leaking); // true when the close path is clean
```

For the non-deterministic memory dimension, `processResourceProbes({ forceGc })` trends `heapUsed` / `rss` / `external` / `arrayBuffers` and active handle/request counts - drive it from a real server under `node --expose-gc`. `npm run test:leak` is the standing lane built on all of it: it spawns the real built server, drives it at a fixed rate over keepalive connections, forces a collection and then works through an unsampled resettle window before opening a measurement window at all (sampling straight after a collection measures the climb back to the working set, which is the most leak-shaped stretch a healthy process ever produces), and gates on the slope with its r-squared floor, independent error-rate and p95-creep ceilings, the heap plus external still retained after forced collections settle at both ends of the run, and any WebSocket connection still registered after a cooldown in which every client has closed; a self-check scenario arms a real leak and fails if the lane does not catch it, so a lane that has quietly stopped working says so instead of reporting health. And for production, the opt-in `resourceGrowthAuditIntervalMs` ws option installs an observe-only trend auditor (a metric plus one throttled warning, never fatal) - the same `createResourceGrowthAuditor({ probes, intervalMs, onGrowth })` factory this subpath exports, so a downstream package can run the identical auditor over its own probes.

---

### Running the adapter test suite

These commands require a clone of the adapter repository. The npm package
does not include the test apps or benchmarks.

```bash
npm test              # static checks and Vitest
npm run test:e2e      # Playwright
npm run test:coverage # unit and browser coverage
```

Use these commands to set up and check the checkout.

| Command               | What it does                                                                         |
| --------------------- | ------------------------------------------------------------------------------------ |
| `npm run bootstrap`   | Root deps if absent, the fixture's own deps, then the doctor                         |
| `npm run doctor`      | Whether this machine can prove anything; `--require-uws` makes a missing addon fatal |
| `npm run verify:fast` | The static gates                                                                     |
| `npm run verify:pr`   | Suite and simulation checks; see CONTRIBUTING.md for the additional hosted jobs       |
| `npm run verify:full` | `verify:pr` plus the Playwright e2e run, which no workflow runs                      |
| `npm run check:links` | Dead anchors and dead relative links in the shipped docs                             |

Unit tests cover store patterns, adapter options, plugin logic, client behavior, and the WebSocket test harness. They run in vitest with the `vmForks` pool.

E2e tests start a real SvelteKit app (`test/fixture/`) with the adapter installed via `file:../..`. Playwright runs two projects:

- **dev** - `vite dev` with the Vite plugin. Tests SSR, static files, WebSocket pub/sub (via `ws` clients), and the real [client entry](./src/client.js) running in Chromium.
- **prod** - `vite build` + `node build/index.js` through uWebSockets.js. Tests the same surface against the production runtime, plus the health check endpoint and 404 handling.

The coverage script collects V8 coverage from both the Playwright server processes
([development server](./src/vite.js), [production handler](./src/runtime/handler.js))
and the browser ([client entry](./src/client.js) via Chrome DevTools Protocol),
then reports them alongside the vitest unit coverage.

Before your first browser run on Linux, install Chromium and its system libraries.

```bash
npm run bootstrap
npx playwright install --with-deps chromium
```

On Windows and macOS, run `npm run bootstrap` and `npx playwright install chromium`.

## Why this project exists

I've been loving Svelte and SvelteKit for a long time. I always wanted to expand on the standard adapters, sifting through the internet from time to time, never finding what I was searching for - a proper high-performance adapter with first-class WebSocket support, native TLS, pub/sub built in, and a client library that just works. So I'm doing it myself.

## Related projects

- [svelte-realtime.dev](https://svelte-realtime.dev/) - Canonical long-form ecosystem guides, searchable reference, and hosted deployment walkthroughs.

- [svelte-adapter-uws-extensions](https://github.com/lanteanio/svelte-adapter-uws-extensions) - Redis and Postgres extensions for svelte-adapter-uws - distributed pub/sub, replay buffers, presence tracking, rate limiting, groups, and DB change notifications
- [svelte-realtime](https://github.com/lanteanio/svelte-realtime) - Realtime RPC and reactive subscriptions for SvelteKit, built on svelte-adapter-uws
- [svelte-realtime-demo](https://github.com/lanteanio/svelte-realtime-demo) - Live demo of svelte-realtime. [Try it here.](https://svelte-realtime-demo.lantean.io/)

The [ecosystem architecture](./docs/architecture.md) defines which package owns transport, application dispatch,
distributed infrastructure, authorization, persistence, failure recovery, and release ordering. Read it when a change crosses repository boundaries.

## License

[MIT](LICENSE)
