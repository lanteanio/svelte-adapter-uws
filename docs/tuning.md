# OS tuning for production

[Package overview](../README.md) | [Public entry points](./entry-points.md)

A current Linux needs no change for a normal site. For many connections at once, look at
the running system first, and raise only the value that is too low.

## Connection tracking

A firewall, and Docker with its own network, can track connections. Every open connection
then takes an entry in a table of fixed size. When the table is full, the kernel drops new
connections to every program on the machine, SSH included, and its log says
`nf_conntrack: table full, dropping packet`.

Compare the entries in use with the limit while the site is busy:

```bash
sysctl net.netfilter.nf_conntrack_count net.netfilter.nf_conntrack_max
```

If `sysctl` does not find these names, nothing is tracked and there is nothing to change. If
the count comes near the limit, set a higher one than you have now:

```bash
echo 'net.netfilter.nf_conntrack_max = 524288' > /etc/sysctl.d/90-my-app.conf
echo nf_conntrack > /etc/modules-load.d/my-app.conf
sysctl --system
```

The first file is read at every start of the machine. The second one loads the connection
tracking before that, because the setting exists only once it is loaded.

## File descriptor limits

Every WebSocket takes one file descriptor of the server. Its files, pipes and other
connections take some more. The hard limit is the one that counts, because Node raises its
soft limit to it at the start. Look at the running server, `<pid>` is its process id:

```bash
grep "open files" /proc/<pid>/limits
```

A systemd service on a current Debian or Ubuntu has 524288. A container has what the Docker
daemon gives it, often much more. Change the limit only when it is too low for you, because
each of these can lower it as well:

- systemd: `LimitNOFILE=1048576` in the `[Service]` part of the unit.
- Compose:

  ```yaml
  services:
    app:
      ulimits:
        nofile: 1048576
  ```

- A server started from a login shell: the two lines below in `/etc/security/limits.conf`,
  then log in again. Services and containers do not read this file. The `*` does not include
  `root`.

  ```text
  *     -  nofile  1048576
  root  -  nofile  1048576
  ```

The server warns at the start when its limit is below 8192. With the [`metrics`](./adapter-options.md#backpressure-and-connection-limits) option configured, the `open_fds` and `fd_soft_limit` gauges chart the live headroom.

### What happens near the limit

The server never takes the last descriptors for connections. It keeps an eighth of the
limit, at least 32 and at most 1,024, for files, databases and itself. A connection past
that is closed at once, HTTP and WebSocket alike, and the others go on. At a limit of 1,024
that leaves room for about 870 connections.

Once the process uses more than three quarters of that room, each worker checks its own
count for a public address before accepting another connection. The share per worker is a
quarter of the room divided by the number of workers, rounded down, with a minimum of 16.
For example, with room for 872 connections and four workers, one worker can refuse the 55th
connection it counts for an address even when the others have counted none. Counting starts
only after the process fills half the room, so earlier connections can be missing from the count.

An IPv6 address counts as its /64 network. The share does not apply to loopback and private addresses, or
when `ADDRESS_HEADER`, `TRUSTED_PROXIES` or `PROXY_PROTOCOL` is set, because a proxy brings all
visitors from one address.

[`ADAPTER-ERR-DESCRIPTORS-LOW`](./errors.md#adapter-err-descriptors-low) says in the log when
connections are closed for this reason. The server reads the limit on Linux and macOS. On
Windows there is none.

### Limit one address in the firewall

The server cannot hold off a visitor who comes from many addresses, and it sees a
connection only after the kernel has taken it. If the app is reachable without a proxy,
let the firewall limit each address. With nftables, for an app on port 3000:

```text
table inet app_guard {
  set held4 { type ipv4_addr; flags dynamic; size 65535; }
  set held6 { type ipv6_addr; flags dynamic; size 65535; }
  chain input {
    type filter hook input priority 0; policy accept;
    tcp dport 3000 ct state new add @held4 { ip saddr ct count over 600 } reject with tcp reset
    tcp dport 3000 ct state new add @held6 { ip6 saddr and ffff:ffff:ffff:ffff:: ct count over 600 } reject with tcp reset
  }
}
```

600 connections are far above what a browser or an office opens. Behind a proxy, set its own
limit instead, such as `limit_conn` in nginx, and close the port of the app to everybody else.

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

**HTTP keepalive:** uWS closes idle HTTP connections after 10 seconds of inactivity. This is compiled into the C++ layer and is not configurable from JavaScript. Behind a reverse proxy (nginx, Caddy, Cloudflare), the proxy manages keepalive for external clients; uWS handles only the proxy-to-app leg. The proxy should give up an idle connection first, as the [proxy configurations](./proxies.md) do.

**Slow downloads:** uWS closes a response about 10 seconds after a write that did not fit into the socket. On a slow line the next write can take longer than that, so the adapter keeps such a response open. It gives up once the socket has not taken anything for 60 seconds, so that a visitor who is gone does not hold the response. While the source of a stream is silent, the adapter cannot tell whether the last piece got out. The 60 seconds start with the next one then. There is no limit on the whole download. A shutdown waits for these responses within `SHUTDOWN_TIMEOUT`.

**Requests without waiting for the answers:** uWS goes on reading one connection while more waits than fits into one read (512 KiB), and nobody else on the worker gets an answer meanwhile. When one connection has had the worker to itself for 25 ms and more than 64 requests, it is closed, and [`ADAPTER-ERR-HTTP-LOOP-HELD`](./errors.md#adapter-err-http-loop-held) says so in the log. The pieces of a chunked request body count as well when they are smaller than 1 KiB, 32 of them as much as a request. Browsers, proxies and health checks wait for each answer and never get there, however slow a page is or however many visitors one connection of a proxy carries. A load test with HTTP pipelining can. The guard has no option. It is in the built server and `createTestServer`; Vite dev reads in small pieces and does not need it. A client with many connections still gets 25 ms for each of them, so [limit the connections of an address](#limit-one-address-in-the-firewall) as well.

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
