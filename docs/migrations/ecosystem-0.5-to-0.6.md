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

Omit packages you do not use. If you installed uWebSockets.js directly for
0.5 and now want the adapter's default, run `npm uninstall uWebSockets.js`
after the combined install. Keep a direct dependency if you choose a
compatible native build yourself. Run `npm exec -- svelte-adapter-uws-preflight`
on the target platform with optional dependencies installed.

1. Apply the [adapter changes](./0.5-to-0.6.md) to server options, hooks and client code.
2. Follow the [extensions guide](https://github.com/lanteanio/svelte-adapter-uws-extensions/blob/dev/MIGRATION.md#05x-to-06x) for any Redis or database changes your application needs.
3. Apply the [realtime changes](https://github.com/lanteanio/svelte-realtime/blob/dev/docs/0.6-upgrade.md) to your components and application code.

Run your application's checks, tests and production build. Start the build
and verify a page load, WebSocket connection, publish and reconnect against
the backends you use. Commit the updated manifest and lockfile together.
Deploy matching browser assets and server workers together. Open tabs keep
the old client until they reload, see
[rolling deployments](../wire-compatibility.md).

## Rollback order

Stop writes that depend on the new storage format. Restore any affected
backend as its guide requires. Restore the whole previous application and
its matching browser assets, workers and native addon. If rebuilding,
restore the old manifest and lockfile together and run `npm ci`. Restart
the workers before resuming writes.

Pages opened on 0.6 never connect to a 0.5 server. Visitors have to load the page
again, a reconnect is not enough. The older server cannot tell them, so the notice
has to be in your first 0.6 build. See [rolling back](../wire-compatibility.md#rolling-back).
