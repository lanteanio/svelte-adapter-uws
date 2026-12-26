<p align="center">
  <a href="https://svelte-realtime.dev">
    <img src="https://svelte-realtime.dev/svelte_orange.png" alt="svelte-realtime" width="240" />
  </a>
</p>

<h1 align="center">svelte-adapter-uws</h1>

<p align="center">Run SvelteKit on uWebSockets.js and serve pages and WebSockets on the same port.</p>

<p align="center">
  <a href="https://svelte-realtime.dev/docs/ecosystem/adapter">Docs</a> |
  <a href="https://svelte-realtime.dev/tutorial">Tutorial</a> |
  <a href="https://svelte-realtime-demo.lantean.io/">Live demo</a>
</p>

## Quick start

Already on `@sveltejs/adapter-node`? See [Replace adapter-node](#replace-adapter-node).

```bash
npx sv create my-app --template minimal --types ts --no-add-ons --no-install
cd my-app
npm install svelte-adapter-uws@next
npm install -D ws
npm exec -- svelte-adapter-uws-preflight
```

When you see `preflight OK`, replace `vite.config.ts` with the following.

```ts
import { sveltekit } from '@sveltejs/kit/vite';
import { defineConfig } from 'vite';
import adapter from 'svelte-adapter-uws';
import uws from 'svelte-adapter-uws/vite';

export default defineConfig({
  plugins: [sveltekit({ adapter: adapter({ websocket: true }) }), uws()]
});
```

## What it looks like

Create `src/hooks.ws.js`. The server replies only to the browser that sent the greeting.

```js run
/** @type {import('svelte-adapter-uws').WebSocketHandler['message']} */
export const message = (ws, { msg, platform }) => {
  if (msg?.type === 'greet') {
    platform.send(ws, 'demo', 'reply', 'Hello from the server!');
  }
};
```

Replace `src/routes/+page.svelte`.

```svelte
<script>
  import { connect, on, status } from 'svelte-adapter-uws/client';

  const reply = on('demo', 'reply');
</script>

<button disabled={$status !== 'open'} onclick={() => connect().send({ type: 'greet' })}>
  Say hello
</button>
{#if $reply}
  <p>{$reply.data}</p>
{/if}
```

Run `npm run dev`, open the local URL and click **Say hello**.
You'll see **Hello from the server!** below the button.

For a production build, run `npm run build` and set your public origin
[when starting the server](./docs/websocket.md#step-4-publish-from-the-server).
The example accepts any visitor. Set [access rules](./docs/authentication.md)
before sending private data.

## Replace adapter-node

Install the adapter in your app and check that its native addon loads.

```bash
npm install svelte-adapter-uws@next
npm exec -- svelte-adapter-uws-preflight
```

Then change the import where you configure the adapter.

```js
// Before: import adapter from '@sveltejs/adapter-node';
import adapter from 'svelte-adapter-uws';
```

`adapter()` serves [HTTP only](./docs/http.md). Routes, load functions and form
actions stay as they are, and `node build` still starts the server. If you pass
options or import the generated handler into your own server, compare the
[adapter options](./docs/adapter-options.md) first. `SOCKET_PATH` is not supported: the
server listens on `HOST` and `PORT`.

To add WebSockets on the same port, set `adapter({ websocket: true })`, add `uws()`
to the Vite plugins and export a named hook such as `message` from
`src/hooks.ws.js`, all as shown above. There is no wrapper around the server.
`node build` then needs [`ORIGIN`](./docs/environment.md), for example
`ORIGIN=http://localhost:3000`, and `vite dev` needs `npm install -D ws`.

## What you get

- [HTTP](./docs/http.md) serves SvelteKit pages, endpoints and precompressed assets.
- [HTTPS](./docs/http.md#quick-start-https) supports native TLS.
- [WebSocket](./docs/websocket.md) delivers live updates to subscribed browsers.
- [WSS](./docs/websocket.md#quick-start-wss-tls-encrypted-websocket) shares your HTTPS listener.
- [Server hooks](./docs/hooks.md) handle upgrades, subscriptions, messages and reconnects.
- [Platform API](./docs/platform.md) sends updates from form actions, endpoints and hooks.
- [Client stores](./docs/client.md) update components when messages arrive.
- [Initial state](./docs/seeding.md) keeps the first render in sync with live changes.
- [Plugins](./docs/plugins.md) add presence, cursors, replay and more.
- [Adapter options](./docs/adapter-options.md) control caching, backpressure and connection limits.
- [Environment variables](./docs/environment.md) configure the server and graceful shutdown.
- [Clustering](./docs/clustering.md) spreads connections across CPU cores.
- [Reverse proxies](./docs/proxies.md) has tested configurations for nginx, Caddy, Apache, HAProxy and Traefik.
- [Deployment](./docs/deployment.md) runs the built app with systemd, Docker Compose, PM2 or on a hosting platform.
- [Docker](./docs/docker.md) packages the built app with its native dependencies.
- [Capacity planning](./docs/capacity/v1/README.md) helps you measure how many users your server can handle.
- [Development](./docs/development.md) explains what runs in Vite, preview and production.
- [Testing](./docs/testing.md) covers real WebSocket connections and deterministic simulation.

See the [live todo example](./docs/todo.md), browse [all imports](./docs/entry-points.md)
or look up an error in [Troubleshooting](./docs/troubleshooting.md).

## Requirements

Use Node 22, 24 or 26 on a [supported platform](./docs/installation.md#adding-the-adapter).
For the quick start use Node 22.17 or later on 22.x, or Node 24 or 26.
The adapter supports SvelteKit 2 and 3, Svelte 5 and [Svelte 4](./docs/svelte-4.md).
The browser client works in current Chromium, Firefox and WebKit browsers.

## Upgrading

Keep related packages on the same release line. See the [migration index](./MIGRATION.md),
[0.5 to 0.6 guide](./docs/migrations/0.5-to-0.6.md) and [changelog](./CHANGELOG.md).

## Contributing and security

[Contributing](./CONTRIBUTING.md) covers local setup and tests.
See the [protocol conformance](./docs/protocol-conformance.md) and
[translation contract](./docs/translating.md) guides for specialized changes.
See [privacy integration](./docs/privacy-integration.md) for data handling.
[Report security problems privately](./SECURITY.md).

## Related packages

The [architecture guide](./docs/architecture.md) shows how the packages work together.

- [svelte-realtime](https://github.com/lanteanio/svelte-realtime) adds RPC and reactive subscriptions.
- [svelte-adapter-uws-extensions](https://github.com/lanteanio/svelte-adapter-uws-extensions) connects Redis and Postgres.
- [svelte-adapter-ws](https://github.com/lanteanio/svelte-adapter-ws) runs on Node with `ws`. Use it to [install without access to GitHub](./docs/installation.md#install-without-access-to-github).
- [svelte-adapter-bunserve](https://github.com/lanteanio/svelte-adapter-bunserve) runs on Bun. Early version, not recommended for production until it reaches 0.6.0.

## License

[MIT](./LICENSE)

This independent project is not affiliated with the Svelte team.
