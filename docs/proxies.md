# Run behind a reverse proxy

[Package overview](../README.md) | [Environment variables](./environment.md)

Pick your proxy and copy its block. Replace `example.com`, the certificate
paths and the port with your own. Each block terminates HTTPS, forwards pages
and WebSockets to the app on port 3000 and passes the visitor's address on.

Start the app the same way behind every proxy on this page:

```bash
HOST=127.0.0.1 PORT=3000 ORIGIN=https://example.com \
ADDRESS_HEADER=x-forwarded-for TRUSTED_PROXIES=127.0.0.1 \
BODY_SIZE_LIMIT=20M node build
```

- `ORIGIN` is the address in the visitor's browser. Forms and WebSockets are
  checked against it.
- `HOST=127.0.0.1` keeps visitors from going around the proxy. Use `0.0.0.0`
  when the proxy runs on another machine, and block the port from outside.
- `TRUSTED_PROXIES` is the address the proxy connects from, so for a proxy in
  its own container it is that container's address or network. The visitor's
  address is read from `X-Forwarded-For` only on those connections.
- `BODY_SIZE_LIMIT` is the largest request body the app accepts. The default is
  512 KB. Where the proxy has a limit of its own, the block sets it to match.

Two settings matter for WebSockets. A quiet connection carries nothing until the
server's ping, which comes after about two minutes with the default
[`idleTimeout`](./adapter-options.md#websocket-options) of 120 seconds. A proxy
that gives up after 60 seconds closes it first, so the blocks allow more time.
Responses that stream need a proxy that passes each piece on at once.

SvelteKit 2 names the scripts and styles of a page rendered on request in the
`Link` header of the response. SvelteKit 3 does so when `output.linkHeaderPreload`
is on. A proxy or CDN that supports `103 Early Hints` can remember that header and
send it ahead of the next answer for the same page, so the browser starts loading
before the page arrives. The header can grow long, so check the header limits of
the proxy. The server sends no 103 itself.

The app closes a connection that was idle for about 10 seconds. The blocks let the
proxy give up such a connection after 4 seconds. Otherwise the app can close it just
when the proxy sends the next request on it. That happens when the app hangs for some
seconds, and a form sent at that moment is answered with 502.

## nginx

```nginx
map $http_upgrade $connection_upgrade {
    default upgrade;
    ''      '';
}

server {
    listen 443 ssl;
    server_name example.com;

    ssl_certificate     /etc/ssl/example.com/cert.pem;
    ssl_certificate_key /etc/ssl/example.com/key.pem;

    # The same as BODY_SIZE_LIMIT. nginx allows 1 MB by default.
    client_max_body_size 20m;

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;

        # WebSockets
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $connection_upgrade;
        proxy_read_timeout 1h;

        # Streamed responses
        proxy_buffering off;

        # Room for long response headers
        proxy_buffer_size 16k;
        proxy_buffers 8 16k;
    }
}
```

`proxy_http_version 1.1` is required. nginx before 1.29.7 speaks HTTP/1.0 to the
app otherwise, and the app refuses every request.

The two buffer lines make room for the `Link` header described above. By default nginx
takes 4 KB of headers, about 50 files, and answers 502 for more. The lines cost memory
only for WebSockets with large messages, about 18 KB for each one. A site with many
thousands of them can give `/ws` a `location` of its own without the two lines.

An `upstream` block also needs `keepalive_timeout 4s;`, as under
[Several servers](#several-servers).

If one app serves multiple public host names, set `HOST_HEADER=x-forwarded-host`
and `PROTOCOL_HEADER=x-forwarded-proto` instead of `ORIGIN`. List every name in
`server_name`. In each HTTPS location above, pass both the public name and scheme
to the app.

```nginx
proxy_set_header X-Forwarded-Host $host;
proxy_set_header X-Forwarded-Proto $scheme;
```

Reject every other host name with a `default_server` block that returns `444`.

```nginx
server {
    listen 443 ssl default_server;
    ssl_certificate     /etc/ssl/example.com/cert.pem;
    ssl_certificate_key /etc/ssl/example.com/key.pem;
    return 444;
}
```

Put the block in its own file under `/etc/nginx/conf.d/`.

## Caddy

```caddyfile
example.com {
	reverse_proxy 127.0.0.1:3000 {
		flush_interval -1
		transport http {
			keepalive 4s
		}
	}
}
```

Caddy gets the certificate itself and forwards WebSockets without further
settings. `flush_interval -1` passes streamed responses on at once.

A reload of the Caddy configuration closes open WebSockets. The client connects
again by itself.

## Apache

Version 2.4.47 or newer, with the modules `ssl`, `proxy` and `proxy_http`
enabled. On Debian and Ubuntu that is `a2enmod ssl proxy proxy_http`.

```apache
<VirtualHost *:443>
    ServerName example.com

    SSLEngine on
    SSLCertificateFile    /etc/ssl/example.com/cert.pem
    SSLCertificateKeyFile /etc/ssl/example.com/key.pem

    ProxyPreserveHost On
    ProxyPass / http://127.0.0.1:3000/ upgrade=websocket timeout=3600 flushpackets=on ttl=4 responsefieldsize=16384
</VirtualHost>
```

`upgrade=websocket` forwards WebSockets over the same line as everything else.
Apache adds the visitor's address to `X-Forwarded-For` itself.
`responsefieldsize` makes room for the `Link` header described above. The default is
8 KB, and Apache answers 502 for more.

## HAProxy

```haproxy
defaults
    mode http
    timeout connect 5s
    timeout client  60s
    timeout server  60s
    # Open WebSockets
    timeout tunnel  1h

frontend web
    bind :443 ssl crt /etc/haproxy/certs/example.com.pem
    option forwardfor
    default_backend app

backend app
    # A new connection for every request. A shorter idle time is not enough.
    option http-server-close
    server app 127.0.0.1:3000
```

HAProxy reads the certificate and the private key from one file. Create it with
`cat cert.pem key.pem > example.com.pem`.

A health check (`option httpchk`) has to send HTTP/1.1 with a `Host` header and ask for
`/readyz`, as shown under [Several servers](#several-servers). By default it sends
HTTP/1.0, which uWebSockets.js 20.72 refuses with `400`.

`option http-server-close` costs time. One core of HAProxy passed on 5,200 pages a second
instead of 6,200, and 15,000 of the smallest answers instead of 49,000. Leave it out if you
need more than that. A form sent while the app hangs can then be lost.

`timeout server` also limits how long a streamed response may stay silent.

## Traefik

Traefik 3 with the file provider. The first file is the static configuration,
`/etc/traefik/traefik.yml`:

```yaml
entryPoints:
  websecure:
    address: ":443"
    transport:
      respondingTimeouts:
        # Time for a whole upload. The default is 60 seconds.
        readTimeout: 10m

serversTransport:
  forwardingTimeouts:
    idleConnTimeout: 4s

providers:
  file:
    filename: /etc/traefik/dynamic.yml
```

The second file is `/etc/traefik/dynamic.yml`. Traefik reloads it when the
file watcher sees a change. With Docker Desktop on Windows, editing a bind
mount from the host can change the contents without notifying the watcher.
The proxy test writes the update from a Linux container and checks for a
new response header before it restarts the app.

```yaml
http:
  routers:
    app:
      rule: "Host(`example.com`)"
      entryPoints: [websecure]
      service: app
      tls: {}
  services:
    app:
      loadBalancer:
        servers:
          - url: "http://127.0.0.1:3000"
        responseForwarding:
          flushInterval: "-1ms"

tls:
  certificates:
    - certFile: /etc/ssl/example.com/cert.pem
      keyFile: /etc/ssl/example.com/key.pem
```

Traefik replaces an `X-Forwarded-For` header sent by the visitor with the
address it sees.

## Several servers

With two servers behind the proxy, the site stays up while you restart one server after the
other. Behind nginx a form can still get lost in rare cases. Three things have to hold:

1. The proxy asks each server for `/readyz`, not for `/healthz`. A server that is about
   to stop answers `/readyz` with 503 at once, and `/healthz` with 200 until the end.
2. The old server serves on until the proxy has noticed that and has given up its idle
   connections. With a check every second and the 4 seconds of the blocks, set
   `SHUTDOWN_DELAY_MS=5000`.
3. The next server is restarted when `/readyz` of the one before has answered 200 for
   three seconds, so that the proxy knows it is back.

The blocks below are for two servers on one machine. The second one is started like the first,
with `PORT=3001`. The servers also need Redis or Postgres to
[pass messages on to each other](./deployment.md#several-cores-and-servers).

While you deploy a new version, the two servers have different builds. A page from one of
them names files below `/_app/immutable/` that the other one does not have, and without
these files no button on the page works. nginx and HAProxy ask the other server when one
answers 404. Caddy and Traefik set a cookie, `lb` or `srv`, that keeps a visitor on one
server. If your app has a base path or another `appDir`, change the path in the blocks.

A page that is still loading when the last server with the old build stops can miss its
files all the same. If that is too much, or your load balancer can neither ask a second
server nor set such a cookie, put the files of the new build on an asset host before you
deploy, and name that host in `paths.assets`.

**nginx.** Put this above the `server` block:

```nginx
upstream app {
    server 127.0.0.1:3000 max_fails=0;
    server 127.0.0.1:3001 max_fails=0;
    keepalive 32;
    keepalive_timeout 4s;
}
```

In `location /`, write `proxy_pass http://app;`. Then add a second location:

```nginx
location /_app/immutable/ {
    proxy_pass http://app;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header Connection "";
    proxy_next_upstream error timeout http_404;
}
```

The free nginx has no health check. It sends a request that one server refuses to the other
one. By default it then leaves the first server out for 10 seconds, and when the second one
restarts in that time, none is left. `max_fails=0` turns that off. If the servers run on
other machines, add `proxy_connect_timeout 2s;` to both locations. Otherwise each try to
reach a machine that is gone takes 60 seconds.

Without a health check nginx uses a server until it stops. A form that arrives in that very
moment can get a 502, because nginx must not send it twice. That is rare: with 200 forms a
second none was lost in 28 restarts. For the copies of the [Compose example](./deployment.md)
take Caddy, HAProxy or Traefik instead: Docker opens the port of a new container before the
app listens, and nginx lost about five forms in each restart there.

**HAProxy.** Replace the `backend`:

```haproxy
backend app
    option http-server-close
    option httpchk
    http-check send meth GET uri /readyz ver HTTP/1.1 hdr Host example.com
    http-check expect status 200
    default-server check inter 1s fall 1 rise 1
    server a 127.0.0.1:3000
    server b 127.0.0.1:3001

    # Ask the other server when one refuses the connection, and for the files of
    # the build also after a 404. No form is sent twice.
    retries 2
    option redispatch 1
    acl asset path_beg /_app/immutable/
    http-request disable-l7-retry unless asset
    retry-on conn-failure empty-response 404
```

With more than two servers raise `retries`, so that a request can reach each of them.

**Caddy:**

```caddyfile
example.com {
	reverse_proxy 127.0.0.1:3000 127.0.0.1:3001 {
		lb_policy cookie
		health_uri /readyz
		health_interval 1s
		flush_interval -1
		transport http {
			keepalive 4s
		}
	}
}
```

**Traefik.** Replace `services` in `dynamic.yml`:

```yaml
http:
  services:
    app:
      loadBalancer:
        servers:
          - url: "http://127.0.0.1:3000"
          - url: "http://127.0.0.1:3001"
        responseForwarding:
          flushInterval: "-1ms"
        sticky:
          cookie:
            name: srv
        healthCheck:
          path: /readyz
          interval: 1s
          timeout: 1s
```

## More than one proxy

With another proxy or a load balancer in front, `X-Forwarded-For` holds one
address per hop. Set `XFF_DEPTH` to the number of proxies you run and list every
one of them in `TRUSTED_PROXIES`. See [environment variables](./environment.md).

## Check your setup

1. Open the page over `https://` and send a form. An answer of 403 means that
   `ORIGIN` differs from the address in the browser.
2. Leave a page with a live connection open for three minutes. The connection
   status must stay `open`.
3. Log `event.getClientAddress()`. It must show the visitor, not `127.0.0.1`.
