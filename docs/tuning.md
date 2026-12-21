# OS tuning for production

[Package overview](../README.md) | [Public entry points](./entry-points.md)

For a deployment targeting a high concurrent-connection count, measure host
limits before copying any tuning values. The examples below are starting
points, not universal settings; validate them against the kernel, container,
service manager, workload, and rollback procedure you actually run.

## Kernel parameters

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

## File descriptor limits

Add to `/etc/security/limits.conf` (takes effect on next login):

```
*     soft  nofile  1024000
*     hard  nofile  1024000
root  soft  nofile  1024000
root  hard  nofile  1024000
```

The wildcard `*` does not apply to the root user on most Linux distributions. If the app runs as root (common in Docker), the explicit `root` lines are required.

## Docker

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

The server checks this at boot: when the soft limit is below 8192 it logs a warning with the remediation above, so a low-limit deployment is caught before the first connection storm instead of during it. With the [`metrics`](./adapter-options.md#backpressure-and-connection-limits) option configured, the `open_fds` and `fd_soft_limit` gauges chart the live headroom.

For a deeper walkthrough, see [Millions of active WebSockets with Node.js](https://unetworkingab.medium.com/millions-of-active-websockets-with-node-js-7dc575746a01) from the uWebSockets.js authors.

## Stress testing: run it from the server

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

## Connection management (uWS defaults)

uWebSockets.js manages connection lifecycle at the C++ level. These are its built-in behaviors:

**HTTP keepalive:** uWS closes idle HTTP connections after 10 seconds of inactivity. This is compiled into the C++ layer and is not configurable from JavaScript. Behind a reverse proxy (nginx, Caddy, Cloudflare), the proxy manages keepalive for external clients; uWS handles only the proxy-to-app leg.

**Slow downloads:** uWS closes a response about 10 seconds after a write that did not fit into the socket. On a slow line the next write can take longer than that, so the adapter keeps such a response open. It gives up once the socket has not taken anything for 60 seconds, so that a visitor who is gone does not hold the response. There is no limit on the whole download. A shutdown waits for these responses within `SHUTDOWN_TIMEOUT`.

**Server identification:** responses carry a `uWebSockets: 20` header naming the stack and its major version, the same way most servers identify themselves through `Server:`. The native library writes it. Adding the same header through the adapter creates a second line.

The native binding has an undocumented switch that affects the entire thread, including unrelated apps sharing its event loop. The adapter leaves that switch alone. If you want to omit the header, remove it at a proxy or CDN (`proxy_hide_header uWebSockets;` in nginx or `header -uWebSockets` in Caddy).

**Slow-loris protection:** uWS requires at least 16 KB/second of throughput from each HTTP client. Connections that send data slower than this (a common DoS technique) are dropped by the C++ layer before they reach your application code.

**WebSocket ping/pong:** Set `idleTimeout` in the adapter's `websocket` option (in seconds) to have uWS send automatic WebSocket ping frames and close connections that don't respond. Use whole seconds from 8 through 960 inclusive, or `0` to disable it. The default is 120 seconds. The client store handles pong automatically.

That check is the server's view of a dead peer; the client's view is its `liveness:1` probe (see [automatic connection behaviors](./client.md#automatic-connection-behaviors)), which works whatever `idleTimeout` is. Setting it to `0` disables the idle timeout, which also disables that liveness check: a connection whose peer has silently gone away is never reaped and keeps its slot.

```js
// vite.config.ts - inside sveltekit({ adapter: ... })
adapter({
  websocket: {
    idleTimeout: 120, // close WS connections silent for 120s
    maxPayloadLength: 16 * 1024 * 1024, // max incoming WS message size
  },
});
```
