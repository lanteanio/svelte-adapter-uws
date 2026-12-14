# Serve HTTP and HTTPS

[Package overview](../README.md) | [Public entry points](./entry-points.md)

## Quick start: HTTP

After [installation](./installation.md), replace the adapter and build
the app. This works with SvelteKit 2 and 3.

The server loads static files into memory at startup and serves precompressed
Brotli and gzip variants. Immutable files without validators return the
full representation (200) even for a range request. See [static file behavior](./adapter-options.md#static-file-behavior).

The adapter can compress SSR HTML and API JSON responses up to 1 MiB
with Brotli or gzip. It weakens a strong `ETag` on compressed responses.
A response that sets a cookie still qualifies for compression from 1 KiB
through 1 MiB. `Set-Cookie` prevents sharing a render between callers.
Requests carrying `Cookie` or `Authorization` skip compression by default.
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

The default `SSL_CIPHER_POLICY=aead` requires forward-secret TLS 1.2 AEAD suites. The native prebuilt rejects TLS 1.2 client-initiated renegotiation and honors the client's order among eligible suites.
See [native security policies](./native-security.md) for compatibility mode,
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

The [proxy guide](./proxies.md) has a complete configuration for nginx, Caddy,
Apache, HAProxy and Traefik.

If your proxy terminates TLS and forwards to HTTP for one public host name:

```bash
HOST=127.0.0.1 ORIGIN=https://example.com ADDRESS_HEADER=x-forwarded-for TRUSTED_PROXIES=127.0.0.1 node build
```

`TRUSTED_PROXIES` is the address the proxy connects from, so for a proxy in its own container set it to that container's address or network. Without `ADDRESS_HEADER`, every visitor shares the proxy's address and shares one WebSocket upgrade rate-limit bucket.

Use `HOST_HEADER` only when one app serves several public host names. The proxy must refuse every other host name (for nginx, add a `default_server` block that returns `444` and pass `proxy_set_header X-Forwarded-Host $host;` on allowed locations):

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
| `PORT_HEADER` | Port number. Leading zeros are ignored in URLs and origin comparisons. |
| `PROTOCOL_HEADER` | `http` or `https` |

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

If your load balancer speaks [PROXY protocol v2](https://www.haproxy.org/download/1.8/doc/proxy-protocol.txt) (HAProxy, AWS NLB, etc.), opt in with `PROXY_PROTOCOL=1`. A listed balancer can supply the effective transport address.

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
