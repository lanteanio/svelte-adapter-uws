# Add WebSockets to SvelteKit

[Package overview](../README.md) | [Public entry points](./entry-points.md)

## Quick start: WebSocket

After [installing the adapter and `ws`](./installation.md), follow these steps.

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
described under [Authentication](./authentication.md#authentication) before exposing protected topics.

### Step 2: Add the Vite plugin (required)

The `uws()` entry in the preceding `vite.config.ts` is **required** when using
WebSockets. It does two things:

1. **Dev mode** - spins up a WebSocket server so `event.platform` works during `npm run dev`
2. **Production builds** - runs your `hooks.ws` file through Vite's pipeline so application aliases, `$env`, and `$app` imports resolve correctly

Without it, `event.platform` won't work in dev. On SvelteKit 3, server modules that import `$app` or `$env` require `uws()`; the standalone build fallback refuses those imports with a configuration hint.

The plugin reads `websocket.handler`, `websocket.path` and `websocket.authPath`
from the adapter. Repeat security and traffic limits directly on `uws()`
to exercise them in dev. See the [Vite plugin options table](./adapter-options.md#vite-plugin-options)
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

The examples use POSIX shell syntax. After `npm run build`, start the
server in PowerShell with these commands.

```powershell
$env:ORIGIN = 'http://localhost:3000'
node build
```

Open `http://localhost:3000`. When the page says Connected, send a JSON
message from the browser console to see it appear on the page.

```js
window.fetch('/api/notify', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ text: 'Hello!' })
});
```

Before deploying, restrict who can publish to the endpoint and subscribe
to notifications. Behind a TLS proxy, set `ORIGIN` to the public HTTPS origin
together with `ADDRESS_HEADER=x-forwarded-for` and `TRUSTED_PROXIES` (set to
the proxy's address or container network; see the [proxy guide](./proxies.md))
so visitors do not share one upgrade rate-limit bucket. With native TLS, supply
both `SSL_CERT` and `SSL_KEY`. You can also authenticate the connection in an
[`upgrade()` hook](./authentication.md#authentication).

---

## Quick start: WSS (TLS-encrypted WebSocket)

WSS encrypts the WebSocket transport; it does not authenticate a client,
authorize a topic, validate application messages, or preserve TLS past a
terminating proxy. First complete all four WebSocket quick-start steps above.
For native WSS, set both `SSL_CERT` and `SSL_KEY`; the upgrade then uses the
same TLS listener as HTTPS. Configure [authentication](./authentication.md#authentication) and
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
