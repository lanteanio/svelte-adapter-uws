# Quick start on Windows x64

On 2026-12-23, a new application followed the [README quick start](../../README.md#quick-start)
on Windows 11 Pro x64 with Git Bash, Node 24.13.1 and npm 11.8.0. It used
SvelteKit 3.7.0, Svelte 5.63.0, Vite 8.4.5, @sveltejs/vite-plugin-svelte 7.4.0,
ws 8.23.4 and TypeScript 6.0.3. The adapter was packed with `npm pack` from the
checkout that holds this README, and its archive was installed in place of
`svelte-adapter-uws@next`.

## Install

```sh
npx sv create my-app --template minimal --types ts --no-add-ons --no-install
cd my-app
npm install ../svelte-adapter-uws-0.6.0-next.99.tgz
npm install -D ws
npm exec -- svelte-adapter-uws-preflight
```

```text
preflight: svelte-adapter-uws@0.6.0-next.99 | Node v24.13.1 | ABI 137 | win32/x64
  OK   node  v24.13.1 (requires >=22.0.0)
  OK   platform  win32/x64
  OK   uWebSockets.js  20.72.0
preflight OK - Node, platform/libc, and the native addon are ready.
```

The three code blocks went into `vite.config.ts`, `src/hooks.ws.js` and
`src/routes/+page.svelte` without changes.

## Development and production

```sh
npm run dev -- --port 24353 --strictPort
npm run build
HOST=127.0.0.1 PORT=24354 ORIGIN=http://localhost:24354 node build
```

Headless Chromium opened each address and clicked **Say hello**. In the control
the hook did not send its reply.

```text
Chromium 147.0.7727.15
npm run dev               Hello from the server!
control without the reply no message
node build                Hello from the server!
```

## Check a contributor checkout

A fresh clone ran the [first contributor commands](../../CONTRIBUTING.md#clone-to-green).

```text
$ npm run bootstrap
  OK   node            v24.13.1 (engines >=22.0.0, baseline 22.23.4)
  OK   npm             11.8.0 (lockfile v3)
  OK   platform        win32/x64
  OK   dependencies    node_modules present
  OK   uWebSockets.js  20.72.0
  OK   fixture         test/fixture dependencies installed
  OK   sockets         can listen on 127.0.0.1
  OK   playwright      chromium installed
  OK - this machine can run every lane.
$ npm run smoke
smoke OK: HTTP /healthz 200; WebSocket subscribe + publish delivered; teardown complete
$ npm run verify:fast
verify:fast OK
```
