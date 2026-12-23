# Quick start on Linux arm64

On 2026-12-23, two new applications ran on Debian 13 arm64 with Node 24.13.1
and npm 11.8.0. Both used SvelteKit 3.7.0, Svelte 5.63.0, Vite 8.4.5,
@sveltejs/vite-plugin-svelte 7.4.0, ws 8.23.4 and TypeScript 6.0.3. Chromium
147.0.7727.15 ran on another computer and reached them through an SSH tunnel.
Session IDs are omitted and long frames are shortened.

## The quick start of this repository

The first application followed the [README quick start](../../README.md#quick-start).
The adapter was packed with `npm pack` from the checkout that holds this README,
and its archive was installed in place of `svelte-adapter-uws@next`.

```sh
npx sv create my-app --template minimal --types ts --no-add-ons --no-install
cd my-app
npm install ../svelte-adapter-uws-0.6.0-next.99.tgz
npm install -D ws
npm exec -- svelte-adapter-uws-preflight
```

```text
preflight: svelte-adapter-uws@0.6.0-next.99 | Node v24.13.1 | ABI 137 | linux/arm64
  OK   node  v24.13.1 (requires >=22.0.0)
  OK   platform  linux/arm64 glibc 2.41
  OK   uWebSockets.js  20.72.0
preflight OK - Node, platform/libc, and the native addon are ready.
```

The three code blocks went into `vite.config.ts`, `src/hooks.ws.js` and
`src/routes/+page.svelte` without changes.

```sh
npm run build
HOST=127.0.0.1 PORT=27102 ORIGIN=http://localhost:27102 node build
npx vite dev --host 127.0.0.1 --port 27103 --strictPort
```

```text
WebSocket handler: src/hooks.ws.js (auto-discovered src/hooks.ws.js, built by Vite plugin)
[svelte-adapter-uws] WebSocket endpoint registered at /ws
[svelte-adapter-uws] Listening on http://127.0.0.1:27102 (bound in 15ms)
[svelte-adapter-uws] Ready for traffic (75ms since boot)
```

The browser clicked **Say hello** on both pages.

```text
27102 GET / 200
27102 < {"type":"subscribed","topic":"demo","ref":1,...}
27102 > {"type":"greet"}
27102 < {"topic":"demo","event":"reply","data":"Hello from the server!"}
27102 page: Hello from the server!
27103 GET / 200
27103 > {"type":"greet"}
27103 < {"topic":"demo","event":"reply","data":"Hello from the server!"}
27103 page: Hello from the server!
```

## The published prerelease

The second application installed `svelte-adapter-uws@0.6.0-next.99` from npm and
followed the README in that package. It builds an HTTP application first, then
adds a page that subscribes to `notifications` and an endpoint that publishes to
it. `sv create` got the options above, because it asks for them otherwise.

```sh
npm install
npm install svelte-adapter-uws@0.6.0-next.99
npm install -D ws
npm exec -- svelte-adapter-uws-preflight
npm run build
HOST=127.0.0.1 PORT=27101 ORIGIN=http://localhost:27101 node build
```

```text
  OK   uWebSockets.js  20.69.0
preflight OK - Node, platform/libc, and the pinned native addon are ready.
```

```text
27101 GET / 200
27101 > {"type":"subscribe-batch","topics":["notifications"],"ref":1}
27101 < {"type":"subscribed","topic":"notifications","ref":1,...}
27101 POST /api/notify {"text":"hello"} OK 200
27101 < {"topic":"notifications","event":"new-message","data":{"text":"hello"},"seq":1,...}
27101 page: Event: new-message
27101 page: Data: {"text":"hello"}
```

All servers stopped after SIGTERM.

```text
[svelte-adapter-uws] Received SIGTERM, shutting down gracefully...
[svelte-adapter-uws] Shutdown complete in 2ms.
```
