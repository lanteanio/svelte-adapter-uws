# Serve HTTP and HTTPS

[Package overview](../README.md) | [Public entry points](./entry-points.md)

## Quick start: HTTP

After [installation](./installation.md), replace the adapter and build
the app. This works with SvelteKit 2 and 3.

The server caches static files in memory at startup (up to 4 MiB per file and
64 MiB total, streaming larger or overflow files directly from disk; the workers
of a cluster share one copy) and serves
precompressed Brotli, zstd and gzip variants. Hashed files under `/_app/immutable/` carry
no validator but still answer a plain byte range with 206; a range sent with `If-Range`
gets the full file. See [static file behavior](./adapter-options.md#static-file-behavior).

The adapter can compress SSR HTML and API JSON responses up to 1 MiB
with Brotli, zstd (Node 22.15+ and 24+) or gzip. It weakens a strong `ETag` on compressed responses.
Bodies up to 64 KiB (8 KiB for gzip) are compressed on the event loop, larger
ones on Node's thread pool, so a large page does not delay WebSocket messages.
A response that sets a cookie still qualifies for compression from 1 KiB
through 1 MiB. `Set-Cookie` prevents sharing a render between callers.
Requests carrying `Cookie` or `Authorization` skip compression by default.
A 206 and any response with a `Content-Range` in bytes are sent as they are.
A list that names its rows there, such as `posts 0-24/319`, is compressed.
Set `Cache-Control: no-transform` on a response to disable compression
even for a request without credentials.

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

These guides use POSIX shell syntax to set environment variables.
To change the host or port, start the built server with those values.

```bash
HOST=0.0.0.0 PORT=8080 node build
```

In PowerShell, set each variable before starting the process. It remains
set in this shell until you remove it or close the shell.

```powershell
$env:HOST = '0.0.0.0'
$env:PORT = '8080'
node build
```

---

## Quick start: HTTPS

Native HTTPS requires both `SSL_CERT` and `SSL_KEY`; with them set,
uWebSockets.js terminates TLS directly and a reverse proxy is optional.

For heavy WebSocket traffic, and when clients send a lot at once (queues of large
messages, uploads over the socket) or an endpoint answers while a large upload
still arrives, terminate TLS at a
[reverse proxy](./proxies.md). Set `websocket.maxBackpressure` high enough
to hold your largest snapshot plus the steady stream of updates that can
arrive while the snapshot is being sent.

The default `SSL_CIPHER_POLICY=aead` requires forward-secret TLS 1.2 AEAD suites. The native prebuilt rejects TLS 1.2 client-initiated renegotiation and honors the client's order among eligible suites.
See [native security policies](./native-security.md) for compatibility mode,
route body budgets and delivery authorization. Use the HTTP configuration above.

**Build and run with TLS:**

```bash
npm run build
SSL_CERT=/path/to/cert.pem SSL_KEY=/path/to/key.pem node build
```

Your app is now running on `https://localhost:3000`.

> Set both `SSL_CERT` and `SSL_KEY` to file paths, not to the PEM text. Startup
> checks that the files are readable and contain a PEM certificate and its
> matching unencrypted PEM private key. If a check fails, the diagnostic names
> the setting and the path. A value that does not look like a path is not
> repeated, so pasted key text stays out of the log.

### Behind a reverse proxy (nginx, Caddy, etc.)

The [proxy guide](./proxies.md) has a complete configuration for nginx, Caddy,
Apache, HAProxy and Traefik.

If your proxy terminates TLS and forwards to HTTP for one public host name:

```bash
HOST=127.0.0.1 ORIGIN=https://example.com ADDRESS_HEADER=x-forwarded-for TRUSTED_PROXIES=127.0.0.1 node build
```

`TRUSTED_PROXIES` is the address the proxy connects from, so for a proxy in its own container set it to that container's address or network. Without `ADDRESS_HEADER`, every visitor shares the proxy's address and shares one WebSocket upgrade rate-limit bucket.

Use `HOST_HEADER` only when one app serves several public host names. The proxy must refuse every other host name and set the forwarded host and scheme itself. For nginx, add a `default_server` block that returns `444`, and pass `proxy_set_header X-Forwarded-Host $host;` and `proxy_set_header X-Forwarded-Proto $scheme;` in each allowed location (see the [proxy guide](./proxies.md#nginx)):

```bash
HOST=127.0.0.1 PROTOCOL_HEADER=x-forwarded-proto HOST_HEADER=x-forwarded-host ADDRESS_HEADER=x-forwarded-for TRUSTED_PROXIES=127.0.0.1 node build
```

```nginx
server {
    listen 443 ssl default_server;
    ssl_certificate /path/to/cert.pem;
    ssl_certificate_key /path/to/key.pem;
    return 444;
}
```

> **Important:** `PROTOCOL_HEADER`, `HOST_HEADER`, `PORT_HEADER`, and `ADDRESS_HEADER` are trusted verbatim by default, and only from a listed peer once `TRUSTED_PROXIES` is set. Only set these when running behind a reverse proxy that overwrites the corresponding headers on every request and rejects unrecognized host names. If the server is directly internet-facing, clients can spoof these values. When in doubt, use a fixed `ORIGIN` instead.

### Forward the public origin

With no `ORIGIN`, the application, `admin()` and `authenticate` use the
request's `Host` or the headers you configured. Use these values.

| Setting | Accepted value |
| --- | --- |
| `HOST_HEADER` | Hostname, IPv4 address or bracketed IPv6 address, optionally with a port |
| `PORT_HEADER` | Decimal port from 0 to 65535. URLs and origin comparisons ignore leading zeros. |
| `PROTOCOL_HEADER` | `http` or `https` in any letter case, without URL encoding. |

Invalid values return HTTP 400 before application code runs. The adapter
warns once for each refused configured header. Built assets and health
probes usually need no URL.

If the proxy appends a value, the last forwarded host, port or protocol
line wins. The same applies to the configured client address except
`x-forwarded-for`, which retains all hops for `XFF_DEPTH`.

### Redirect aliases

Set `ORIGIN=https://example.com CANONICAL_HOST_ALIASES=www.example.com`
to redirect listed aliases with HTTP 308. This preserves the method, raw
path and query before static, prerendered and SSR handling.

Aliases use `Host` or your configured host and port headers, following the
same last-line rule. Other forwarding headers have no effect. Unlisted
hosts, including container and loopback names, keep working. Health checks
and other built-in endpoints stay outside this redirect.

### Select trusted proxies

To make the trust mechanical instead of topological, set `TRUSTED_PROXIES` to a comma-separated list of proxy addresses or CIDR ranges (IPv4 and IPv6):

```bash
ADDRESS_HEADER=x-forwarded-for TRUSTED_PROXIES=10.0.0.0/8,::1 node build
```

The adapter checks the immediate socket peer before using `ADDRESS_HEADER`,
`HOST_HEADER`, `PROTOCOL_HEADER` or `PORT_HEADER`. If the peer is unlisted,
the URL uses `Host` and the listener's TLS state. An allowlist containing
only commas or whitespace stops startup.

IPv4-mapped IPv6 addresses use prefixes from 96 to 128. For example,
`::ffff:a00:0/104` covers the same range as `10.0.0.0/8`. Dotted notation
also accepts IPv4 prefixes from 0 to 32, as in `::ffff:10.0.0.0/8`.
An IPv6 range such as `::/0` matches only IPv6 peers.

For `X-Forwarded-For`, include every proxy between the listener and the
position you want to inspect.

1. The resolver strips IPv4 ports and IPv6 brackets and ports. Other tokens,
   such as `unknown`, are trimmed and treated as unlisted.
2. It walks from the right, stopping at the first unlisted hop or
   `XFF_DEPTH`, even when the chain is short.
3. On a short chain, SSR `getClientAddress()` and the rate limiter fall back
   to the effective transport address if all hops are listed or the
   allowlist is unset. SSR reports a configuration error if a trusted
   writer omits the configured header.

SSR, `authenticate`, `upgrade` and `userData` use
[one spelling per client address](./native-security.md#one-spelling-per-client-address).

If your load balancer speaks [PROXY protocol v2](https://www.haproxy.org/download/1.8/doc/proxy-protocol.txt) (HAProxy's `send-proxy-v2`, for example), opt in with `PROXY_PROTOCOL=1`. A listed balancer can supply the effective transport address. Let it send the addresses alone: the length in its header may be at most 36, so IPv4 leaves 24 bytes for extra fields (TLVs) and IPv6 none. A request behind a longer header gets no answer.

To honor `ADDRESS_HEADER`, `HOST_HEADER`, `PROTOCOL_HEADER` or `PORT_HEADER` as well, include the proxy that wrote the header in `TRUSTED_PROXIES`. Its address appears as the PROXY-protocol source.

If that source is unlisted, it remains the client address and the adapter logs one warning naming the refused hop. Without an allowlist any peer that can reach the listener may supply a PROXY-protocol source.

### Repeated header lines

| Repeated header | Result |
| --- | --- |
| `host`, `content-length`, `transfer-encoding`, `content-type`, `authorization`, `proxy-authorization`, `origin` | HTTP 400, including WebSocket upgrades |
| `cookie` | Join with `"; "`, as at an HTTP/2 to HTTP/1.1 proxy |
| `set-cookie` | Keep the first line. An expiry date may contain a comma. |
| Single-valued proxy headers | Keep the last line |
| `x-forwarded-for` and other headers | Join with `", "` in arrival order |

Single-valued fields include the configured protocol, host, port and
address headers except `x-forwarded-for`. The same rule covers common
spellings such as `x-forwarded-proto`, `x-forwarded-host`, `x-forwarded-port`,
`x-real-ip`, `cf-connecting-ip` and `true-client-ip` even without configuration.

Chains such as `x-original-forwarded-for`, `forwarded` and `via` are normally
joined. Naming one as `ADDRESS_HEADER` selects just its last line. See the
[header provenance exception](./transport-availability.md#identity-header-line-provenance)
for transports without raw line counts.

---

## Omitting the uWebSockets response header

The upstream prebuilt `uWebSockets.js` addon appends a `uWebSockets: 20`
response header from native C++ (`HttpResponse.h`), so JavaScript middleware
cannot strip it at runtime.

### Simpler alternatives first

Before compiling native C++ yourself, check whether one of these options fits:

- **Behind nginx**: add `proxy_hide_header uWebSockets;` in the `location` block.
- **Behind Caddy**: add `header_down -uWebSockets` inside `reverse_proxy`. This
  covers HTTP responses. Caddy does not apply `header_down` to a `101` response,
  so the WebSocket handshake keeps the header.
- **No native build or npm-only environments**: use
  [svelte-adapter-ws](https://www.npmjs.com/package/svelte-adapter-ws) (Node
  `http`/`https`) or
  [svelte-adapter-bunserve](https://www.npmjs.com/package/svelte-adapter-bunserve)
  (Bun), neither of which emits a `uWebSockets` header. The Bun adapter is an early version,
  not recommended for production until it reaches 0.6.0.

### Self-building `uWebSockets.js` with `UWS_HTTPRESPONSE_NO_WRITEMARK`

Upstream guards the banner behind `#ifndef UWS_HTTPRESPONSE_NO_WRITEMARK` in
`uWebSockets/src/HttpResponse.h`. Because `src/addon.cpp` includes `Http3App.h`,
the build compiles against the pinned `boringssl` and `lsquic` submodules
(`-DLIBUS_USE_QUIC -DLIBUS_USE_OPENSSL`), not system OpenSSL alone.

`0.6.0-next.98` and `0.6.0-next.99` do not load a self-built addon. They bundle
the prebuilt one, ignore the override and refuse changed files with
`ERR_UWS_INTEGRITY`. Use a later release.

Release tags on `uNetworking/uWebSockets.js` (such as `v20.72.0`) live on the
`binaries` branch and contain a `source_commit` pointer to the matching C++
source revision. Run this script in a fresh container that matches your
deployment OS, glibc and Node major. It was tested on Debian 13 x64
(`node:22-trixie`). Set `UWS_TAG` to the release your adapter pins:

```bash
set -euo pipefail

# Build prerequisites (Debian 13 / node:22-trixie)
apt-get update && apt-get install -y --no-install-recommends \
  build-essential cmake zlib1g-dev perl curl ca-certificates git

UWS_TAG=v20.72.0
NODE_VER=$(node -v)
NODE_ABI=$(node -p 'process.versions.modules')
ARCH=$(node -p 'process.arch')
JOBS=$(nproc)

# 1. Fetch release package metadata and resolve source_commit
git clone --depth 1 --branch "$UWS_TAG" https://github.com/uNetworking/uWebSockets.js.git /tmp/uws-pkg
SRC_SHA=$(tr -d '\r\n' < /tmp/uws-pkg/source_commit)

# 2. Check out the matching source commit and submodules
git clone --filter=blob:none https://github.com/uNetworking/uWebSockets.js.git /tmp/uws-src
cd /tmp/uws-src
git checkout "$SRC_SHA"
git submodule update --init --depth 1 uWebSockets
git -C uWebSockets submodule update --init --depth 1 uSockets
git -C uWebSockets/uSockets submodule update --init --recursive --depth 1 boringssl lsquic

# 3. Build BoringSSL (crypto + ssl) and lsquic
mkdir -p "uWebSockets/uSockets/boringssl/${ARCH}"
cmake -S uWebSockets/uSockets/boringssl -B "uWebSockets/uSockets/boringssl/${ARCH}" \
  -DCMAKE_POSITION_INDEPENDENT_CODE=ON -DCMAKE_BUILD_TYPE=Release
cmake --build "uWebSockets/uSockets/boringssl/${ARCH}" --target crypto ssl -j "$JOBS"

mkdir -p "uWebSockets/uSockets/lsquic/${ARCH}"
cmake -S uWebSockets/uSockets/lsquic -B "uWebSockets/uSockets/lsquic/${ARCH}" \
  -DCMAKE_POSITION_INDEPENDENT_CODE=ON \
  -DBORINGSSL_DIR=../boringssl \
  -DCMAKE_BUILD_TYPE=Release \
  -DLSQUIC_BIN=Off
cmake --build "uWebSockets/uSockets/lsquic/${ARCH}" --target lsquic -j "$JOBS"

# 4. Download Node headers and v8-fast-api-calls.h for the exact Node version
mkdir -p /tmp/node-headers
curl -fsSL "https://nodejs.org/dist/${NODE_VER}/node-${NODE_VER}-headers.tar.gz" | tar -xz -C /tmp/node-headers
curl -fsSL "https://raw.githubusercontent.com/nodejs/node/${NODE_VER}/deps/v8/include/v8-fast-api-calls.h" \
  -o "/tmp/node-headers/node-${NODE_VER}/include/node/v8-fast-api-calls.h"
INC_NODE="/tmp/node-headers/node-${NODE_VER}/include/node"

# 5. Compile uSockets and the addon with -DUWS_HTTPRESPONSE_NO_WRITEMARK
mkdir -p /tmp/uws-obj
cd /tmp/uws-obj

gcc -DLIBUS_USE_LIBUV -DLIBUS_USE_QUIC -DLIBUS_USE_OPENSSL -flto=auto -O3 -fPIC -pthread -c \
  -I "/tmp/uws-src/uWebSockets/uSockets/lsquic/include" \
  -I "/tmp/uws-src/uWebSockets/uSockets/boringssl/include" \
  -I "/tmp/uws-src/uWebSockets/uSockets/src" \
  -I "$INC_NODE" \
  /tmp/uws-src/uWebSockets/uSockets/src/*.c \
  /tmp/uws-src/uWebSockets/uSockets/src/eventing/*.c \
  /tmp/uws-src/uWebSockets/uSockets/src/crypto/*.c

g++ -DUWS_HTTPRESPONSE_NO_WRITEMARK -DUWS_WITH_PROXY -DUWS_REMOTE_ADDRESS_USERSPACE \
  -DLIBUS_USE_LIBUV -DLIBUS_USE_QUIC -DLIBUS_USE_OPENSSL -flto=auto -O3 -fPIC -pthread -std=c++20 -c \
  -I "/tmp/uws-src/uWebSockets/uSockets/boringssl/include" \
  -I "/tmp/uws-src/uWebSockets/uSockets/src" \
  -I "/tmp/uws-src/uWebSockets/src" \
  -I "$INC_NODE" \
  /tmp/uws-src/src/addon.cpp \
  /tmp/uws-src/uWebSockets/uSockets/src/crypto/sni_tree.cpp

OUT_NODE="uws_linux_${ARCH}_${NODE_ABI}.node"
g++ -pthread -flto=auto -O3 *.o \
  "/tmp/uws-src/uWebSockets/uSockets/boringssl/${ARCH}/libssl.a" \
  "/tmp/uws-src/uWebSockets/uSockets/boringssl/${ARCH}/libcrypto.a" \
  "/tmp/uws-src/uWebSockets/uSockets/lsquic/${ARCH}/src/liblsquic/liblsquic.a" \
  -std=c++20 -shared -static-libstdc++ -static-libgcc -s \
  -o "/tmp/${OUT_NODE}"

# 6. Pack a standalone npm tarball with everything but the prebuilt binaries
mkdir -p /tmp/uws-pack
find /tmp/uws-pkg -maxdepth 1 -type f ! -name '*.node' -exec cp -t /tmp/uws-pack {} +
cp "/tmp/${OUT_NODE}" "/tmp/uws-pack/${OUT_NODE}"
cd /tmp/uws-pack
npm pack
```

This writes `/tmp/uws-pack/uWebSockets.js-20.72.0.tgz`. Its Linux x64 binary
needs only `libc` and `libm` at runtime.

### Wiring the local tarball into your app

Copy the tarball to `vendor/` in your project, and into the Docker build context
before the install step. Remove any other root `uWebSockets.js` dependency, then
override the adapter's default:

- **npm** (`package.json`):

```json
{
  "overrides": {
    "uWebSockets.js": "file:./vendor/uWebSockets.js-20.72.0.tgz"
  }
}
```

- **pnpm 12** (`pnpm-workspace.yaml`). This replaces the
  `"svelte-adapter-uws>uWebSockets.js": "-"` override from
  [package managers](./native-security.md#package-managers):

```yaml
overrides:
  "uWebSockets.js": "file:./vendor/uWebSockets.js-20.72.0.tgz"
```

- **Yarn 1 and 4** (`package.json`):

```json
{
  "resolutions": {
    "uWebSockets.js": "file:./vendor/uWebSockets.js-20.72.0.tgz"
  }
}
```

To build or run the app on macOS, Windows or Linux arm64 too, copy the other
`uws_*.node` files from `/tmp/uws-pkg/` into `/tmp/uws-pack/` before `npm pack`.
Those platforms still send the header.

### Verify the override

```bash
npm explain uWebSockets.js
npm exec -- svelte-adapter-uws-preflight
curl -sS -D - http://127.0.0.1:3000/healthz
```

With npm, `npm explain` must show your `file:` path. Preflight checks that an
addon loads, not which one. The `curl` output must not contain a `uWebSockets`
header.

For the WebSocket, save this as `check-upgrade.mjs`. It prints the header of the
`101` response, then sends a ping and waits for the same payload in the pong:

<!-- doc-code: no-run reason="external-service: the running app" -->
```js
import { request } from 'node:http';
import { randomBytes } from 'node:crypto';

const url = new URL(process.argv[2] ?? 'http://127.0.0.1:3000/ws');
const key = randomBytes(16).toString('base64');
const upgrade = request(url, {
	headers: {
		Connection: 'Upgrade',
		Upgrade: 'websocket',
		Origin: process.argv[3] ?? url.origin,
		'Sec-WebSocket-Key': key,
		'Sec-WebSocket-Version': '13'
	}
});

function finish(ok, message) {
	console.log(message);
	process.exit(ok ? 0 : 1);
}

setTimeout(() => finish(false, 'no answer within 5 seconds'), 5000);
upgrade.on('error', (error) => finish(false, error.message));
upgrade.on('response', (res) => finish(false, `upgrade refused with ${res.statusCode}`));
upgrade.on('upgrade', (res, socket, head) => {
	const header = res.headers.uwebsockets;
	console.log(`101, uWebSockets header: ${header ?? 'absent'}`);

	// A masked ping frame. The server must send the same payload back in a pong.
	const payload = Buffer.from('header-check');
	const mask = randomBytes(4);
	const masked = payload.map((byte, i) => byte ^ mask[i % 4]);
	socket.write(Buffer.concat([Buffer.from([0x89, 0x80 | payload.length]), mask, masked]));

	const pong = Buffer.concat([Buffer.from([0x8a, payload.length]), payload]);
	let received = head;
	socket.on('close', () => finish(false, 'closed before the pong'));
	const read = (chunk) => {
		received = Buffer.concat([received, chunk]);
		if (received.includes(pong)) finish(header === undefined, 'ping payload echoed');
	};
	socket.on('data', read);
	read(Buffer.alloc(0));
});
upgrade.end();
```

```bash
node check-upgrade.mjs http://127.0.0.1:3000/ws
```

It prints `101, uWebSockets header: absent` and `ping payload echoed` and exits
with 0. With the prebuilt addon it prints `20` and exits with 1.

The addon links BoringSSL and `lsquic` statically. Rebuild the tarball whenever
the adapter pins a newer `uWebSockets.js` release, or you change the Node major
or base OS image.
