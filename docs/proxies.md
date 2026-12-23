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

The two buffer lines make room for the `Link` header, in which SvelteKit 2 names the
scripts and styles of a page. By default nginx takes 4 KB of headers, about 50 files,
and answers 502 for more. The lines cost memory only for WebSockets with large messages,
about 18 KB for each one. A site with many thousands of them can give `/ws` a
`location` of its own without the two lines.

An `upstream` block also needs `keepalive_timeout 4s;`.

If one app serves multiple public host names, set `HOST_HEADER=x-forwarded-host`
and `PROTOCOL_HEADER=x-forwarded-proto` instead of `ORIGIN`. In each HTTPS
location above, pass both the public name and scheme to the app.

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
`responsefieldsize` makes room for a long `Link` header, in which SvelteKit 2 names the
scripts and styles of a page. The default is 8 KB, and Apache answers 502 for more.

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

If you enable active health checks (`option httpchk`), send HTTP/1.1 with a
`Host` header (for example `option httpchk` together with
`http-check send meth GET uri /healthz ver HTTP/1.1 hdr Host example.com`).
HAProxy's bare `option httpchk` defaults to HTTP/1.0, which uWebSockets.js
20.72 refuses with `400`.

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
