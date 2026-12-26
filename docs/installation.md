# Installation

[Package overview](../README.md) | [Public entry points](./entry-points.md)

## Starting from scratch

Before running `sv create`, use Node 22.17 or later on 22.x, or Node 24 or
later. SvelteKit 3 requires the newer version even during installation.

```bash
npx sv create my-app --template minimal --types ts --no-add-ons --no-install
cd my-app
npm install
```

Current `sv create` projects keep SvelteKit options in `vite.config.ts`. After
installing the adapter below, edit that existing file using the consolidated
[HTTP example](./http.md#quick-start-http). Do not add a separate `svelte.config.js`.
SvelteKit 3 stops the build with `config_file_unsupported` if it finds one.
SvelteKit 2.62 and later in the 2.x line warn and ignore that file when
you pass options to `sveltekit(...)`.

The examples use the SvelteKit 3 scaffold's `#lib/*` imports. In `package.json`,
`"imports": { "#lib/*": "./src/lib/*" }` maps `#lib/server/auth.js` to
`src/lib/server/auth.js`. On SvelteKit 2, use `$lib/` instead or add
`alias: { "#lib": "src/lib" }` to the Kit options to keep the imports as written.

## Adding the adapter

For the 0.6 prerelease, run this in the application directory. If you also
use extensions or realtime, follow the [combined install](#version-compatibility).

```bash
npm install svelte-adapter-uws@next
```

Keep the adapter in production dependencies. Installation runs no adapter
scripts. The adapter loads uWebSockets.js when SvelteKit calls `adapt()`,
and the generated server loads it again at startup on the deployment host.
Client-only projects and builds that select another adapter need no opt-out.

With pnpm 11 or 12, [pin the addon](./native-security.md#package-managers)
before installing. This keeps pnpm's default restrictions on transitive URL
dependencies. The adapter requires no build script approval.

> **Docker:** Use `node:22-trixie-slim` or another glibc >= 2.38 image. Bookworm-based images and Alpine won't work. See [Deploying with Docker](./docker.md#deploying-with-docker).

The pinned addon ships binaries for these platforms. There is no source build fallback.

| platform | arch       | note                                              |
| -------- | ---------- | ------------------------------------------------- |
| linux    | x64, arm64 | glibc >= 2.38. musl (Alpine) has no binary at all |
| darwin   | x64, arm64 |                                                   |
| win32    | x64        | no arm64 binary is published                      |

Use Node 22, 24 or 26. The manifest declares a floor of `>=22.0.0`, but
only those three majors have binaries.

For contributors, `.nvmrc` pins 22.23.4 for local development, Windows
and specialized CI jobs. Linux tests the latest patch of each supported
major. Read the setup-node log to reproduce a job.

For WebSocket development, install `ws` too.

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

Continue only after the command prints `preflight OK`. A `WARN` line above it names a
uWebSockets.js version that loads but is older than the adapter supports.

## Version compatibility

The adapter runtime requires Node `>=22.0.0` and a matching native binary.
For a new project with `sv create` and SvelteKit 3, use Node 22.17 or later
on 22.x, or Node 24 or later on a [supported major](#adding-the-adapter).

Choose [HTTP](./http.md) or [WebSockets](./websocket.md).
See [TypeScript setup](./development.md#typescript-setup) to type `event.platform`.

Use the same release line for the adapter, svelte-realtime and
svelte-adapter-uws-extensions. The 0.6 prereleases support SvelteKit 2 and 3
and wire revision 1. The published package lists its peer ranges and tested
Kit versions in [installTuple](./releasing.md#install-tuples).

If your app also uses extensions or realtime, install all the packages
you use in one command to resolve their peers together. Omit unused packages.

```bash
npm install --save-exact svelte-adapter-uws@next svelte-adapter-uws-extensions@next svelte-realtime@next
```

Follow the [application upgrade guide](./migrations/ecosystem-0.5-to-0.6.md)
for native dependency cleanup, preflight and rollback.

The 0.6 adapter fetches uWebSockets.js **v20.72.0** from the upstream GitHub
release archive. It supports the 20.x API from v20.69.0 on platforms with a
matching Node binary. `0.6.0-next.98` and `0.6.0-next.99` bundle v20.69.0
instead and load nothing else. In later releases an application can select
another compatible release as
a direct dependency or with a package manager override (including a self-built
tarball compiled with `UWS_HTTPRESPONSE_NO_WRITEMARK`; see
[omitting the uWebSockets response header](./http.md#omitting-the-uwebsockets-response-header)).
On a network that cannot reach GitHub, [use another adapter](#install-without-access-to-github).

The stable 0.5.12 install uses a Git dependency and requires a Git client on PATH.

```bash
npm install svelte-adapter-uws@0.5.12 github:uNetworking/uWebSockets.js#v20.69.0
```

Choose compatible release lines for the adapter, realtime and extensions.
npm can reject a cross-series combination when the adapter falls outside a
declared peer range. Other package managers may only warn. Two prereleases
can satisfy those ranges without having been tested together. Check the
versions in the startup banner after upgrading.

### Install without access to GitHub

[svelte-adapter-ws](https://www.npmjs.com/package/svelte-adapter-ws) serves the same
app on Node with the `ws` library. It has the same hooks, client, plugins and platform,
and everything it needs comes from npm. In an app that uses svelte-adapter-uws already:

```bash
npm uninstall svelte-adapter-uws uWebSockets.js
npm install svelte-adapter-ws
```

Then replace `svelte-adapter-uws` with `svelte-adapter-ws` in every import, in your
types and in `src/app.d.ts`, also in subpaths such as `svelte-adapter-uws/vite` and
`svelte-adapter-uws/client`. Imports of `svelte-realtime`, `svelte-adapter-uws-extensions`
and `$live` stay as they are. Delete the lockfile entry of the old adapter with a fresh
`npm install`, build, and start the server with `node build` as before.

The other adapter is slower with many connections and large topics, because the
messages go through JavaScript. Its README
[lists the differences](https://github.com/lanteanio/svelte-adapter-ws#how-it-differs-from-svelte-adapter-uws).

### Deprecated names

A deprecated name keeps working until the next major version. This does not cover
prereleases (`-next`): names can change between them.

At startup, the production server prints the adapter version that produced
the build, the wire revision from `protocol.schema.json` and the installed
versions of `svelte-realtime` and `svelte-adapter-uws-extensions`.

- `not installed` means the package is absent.
- `unresolvable` means the package exists but cannot be read. Repair the installation.

Read these versions at `platform.introspect().versions`. When two deployments,
logs, or diagnostic reports disagree, compare them first. A partial
upgrade or registry cooldown can leave allowed peer ranges resolving to
different concrete package versions.
