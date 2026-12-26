# Upgrade an application from 0.5.x to 0.6.x

[migration index](../../MIGRATION.md) | [adapter guide](./0.5-to-0.6.md) |
[compatibility table](../installation.md#version-compatibility)

Save your current package manifest, lockfile and deployable application. If you
use persistent storage, check the extensions guide and take any required
snapshots before changing the data.

## Ordered package upgrade

Install the packages your application uses in **one npm command**. Installing
one package at a time can leave npm trying to resolve 0.5 peers against 0.6.
For an application using the adapter, extensions and realtime together, run
the following from the application directory during the 0.6 prerelease.

```bash
npm install --save-exact svelte-adapter-uws@next svelte-adapter-uws-extensions@next svelte-realtime@next
```

Omit packages you do not use. The adapter brings its native addon. If you
installed uWebSockets.js directly for 0.5, run `npm uninstall uWebSockets.js`
after the combined install, or the application keeps running the old one. Keep
a direct dependency only if you choose a compatible native build yourself. Run
`npm exec -- svelte-adapter-uws-preflight`
on the target platform with optional dependencies installed.

1. Apply the [adapter changes](./0.5-to-0.6.md) to server options, hooks and client code.
2. Follow the [extensions guide](https://github.com/lanteanio/svelte-adapter-uws-extensions/blob/dev/MIGRATION.md#05x-to-06x) for any Redis or database changes your application needs.
3. Apply the [realtime changes](https://github.com/lanteanio/svelte-realtime/blob/dev/docs/0.6-upgrade.md) to your components and application code.

Run your application's checks, tests and production build. Start the build
and verify a page load, WebSocket connection, publish and reconnect against
the backends you use. Commit the updated manifest and lockfile together.
Deploy matching browser assets and server workers together.

## Pages left open on 0.5

A page opened on 0.5 reconnects by itself and goes on working with the old client. The
new server cannot make it reload, that only works for
[pages from 0.6](../wire-compatibility.md). Two things can look wrong until the visitor
loads the page again:

- A page that shows cursors without reading their topic keeps the old cursor of a person
  next to the new one, and does not show people who are not moving. The same can happen
  where the server grants the topic only after it has refused the page's own subscribe.
- With svelte-realtime every stream topic is answered once with `FORBIDDEN` after the
  reconnect, although its data keeps coming. An app that shows `$denials` to visitors
  shows a false error. The `error` store of the stream has it for a moment, so an error
  box can flash.

A notice that asks visitors to load the page again has to be in your last 0.5 build, for
example with `updated` from SvelteKit and `version.pollInterval` set.

## Rollback order

Stop writes that depend on the new storage format. Restore any affected
backend as its guide requires. Restore the whole previous application and
its matching browser assets, workers and native addon. If rebuilding,
restore the old manifest and lockfile together and run `npm ci`. Restart
the workers before resuming writes.

Pages opened on 0.6 never connect to a 0.5 server. Visitors have to load the page
again, a reconnect is not enough. The older server cannot tell them, so the notice
has to be in your first 0.6 build. See [rolling back](../wire-compatibility.md#rolling-back).
