# Put the app into production

[Package overview](../README.md) | [Environment variables](./environment.md)

There are four ways to run the built app. If you do not know which one to take, take systemd.

- [systemd](#systemd): one app on a server of your own.
- [Docker Compose](#docker-compose): several copies of an image on a server of your own.
- [PM2](#pm2): if you use it already.
- [A hosting platform](#hosting-platforms): it builds and starts the app for you.

A server of your own needs Debian 13, Ubuntu 24.04 or newer, or another Linux with
[glibc 2.38](./installation.md#adding-the-adapter). Run the commands there as `root`, if need be
after `sudo -i`. Once the app runs, put [a proxy](#the-proxy) in front of it, which adds HTTPS.

Replace `example.com` with your own domain everywhere on this page.

## Node and the app

For systemd and PM2. Node has to be version 22, 24 or 26. The `nodejs` package of Debian 13
and Ubuntu 24.04 is older, [NodeSource](https://github.com/nodesource/distributions) has a
newer one:

```bash
apt-get update
apt-get install -y curl
curl -fsSL https://deb.nodesource.com/setup_24.x -o nodesource.sh
bash nodesource.sh
apt-get install -y nodejs
```

Build the app on your own computer and copy it to the server:

```bash
npm run build
ssh root@example.com mkdir -p /srv/app
scp -r build package.json package-lock.json root@example.com:/srv/app/
```

If the server lets nobody log in as `root`, copy the files to your own folder there and move
them to `/srv/app` with `sudo mv`.

The build needs its packages next to it. Install them on the server and check that the
adapter runs there:

```bash
cd /srv/app
npm ci --omit=dev
npm exec -- svelte-adapter-uws-preflight
```

Go on when it prints `preflight OK`.

## systemd

Create a user for the app, so that it does not run as `root`. Then copy the
[unit](../examples/deployment/svelte-adapter-uws.service) that comes with the adapter:

```bash
useradd --system --shell /usr/sbin/nologin my-app
cp node_modules/svelte-adapter-uws/examples/deployment/svelte-adapter-uws.service /etc/systemd/system/my-app.service
```

Open `/etc/systemd/system/my-app.service` and set `ORIGIN` to the address in the visitor's
browser. Settings of your own app, such as the address of a database, get a line like it, with
`%%` for each `%`. Then start the app:

```bash
systemctl daemon-reload
systemctl enable --now my-app
```

The last command returns once the app accepts traffic. If it fails, `journalctl -u my-app`
says why. systemd also starts the app with the machine, and again when it crashes or hangs.

The app can read `/srv/app` but not write to it. If it has to store files, add the line
`StateDirectory=my-app` below `User=`. The app can then write to `/var/lib/my-app`.

**A new version.** Build it and copy it to the server as above, but to `/srv/app-new`. Then
install its packages and swap the folders:

```bash
cd /srv/app-new
npm ci --omit=dev
systemctl stop my-app
rm -rf /srv/app-old
mv /srv/app /srv/app-old
mv /srv/app-new /srv/app
systemctl start my-app
```

The site is away for a few seconds. The version before is in `/srv/app-old`.

## Docker Compose

1. Install [Docker Engine](https://docs.docker.com/engine/install/) on the server. The
   instructions there include the Compose plugin.
2. Add three files to your project:
   - the first [Dockerfile](./docker.md) of the Docker page,
   - a file `.dockerignore` with the line `node_modules`,
   - [`compose.yaml`](../examples/deployment/compose.yaml), a copy of
     `node_modules/svelte-adapter-uws/examples/deployment/compose.yaml`.
3. In `compose.yaml`, change `image` to `my-app`. The file starts four copies of the app. They
   need [Redis or Postgres](#several-cores-and-servers) to share messages. Without it, change
   `replicas` to `1` and `published` to `"3000"`.
4. Copy the project to `/srv/my-app` on the server, for example with `git clone`. Then build the
   image there and start it:

   ```bash
   cd /srv/my-app
   echo "ORIGIN=https://example.com" >> .env
   docker build -t my-app .
   docker compose up -d --wait
   ```

   `ORIGIN` is the address in the visitor's browser. The last command returns when all copies are
   ready. If it fails, `docker compose logs` says why.

`init: true` in the file puts an init process in front of node, which can then
[end itself](./clustering.md#diagnose-worker-startup) with `SIGKILL`.

A setting of your own app goes into `.env` as well. A line such as
`DATABASE_URL: ${DATABASE_URL}` below `environment` in `compose.yaml` passes it on to the app.

The copies are on ports 3000 to 3003 of the server, and only the server itself can reach them.
Docker passes the requests of the proxy on from the address `172.16.238.1`, so the file names
that one in `TRUSTED_PROXIES`. If Docker says that the network overlaps with another one,
change the three addresses with `172.16.238` in the file.

**A new version.** Bring the new files to `/srv/my-app`. This builds the image and replaces one
copy after the other. A plain `docker compose up -d` would stop all of them at once. With only
one copy the site is away for some seconds.

```bash
cd /srv/my-app
docker build -t my-app .
for copy in $(docker compose ps -q app); do
  docker stop "$copy" && docker rm "$copy"
  docker compose up -d --no-recreate --wait || break
  sleep 3
done
```

If a new copy does not get ready, the loop ends and the other old copies stay.
`docker compose logs` says why. `docker compose ps -a` shows the name of the broken copy. Remove
it with `docker rm -f` and that name before you try again.

The file is not for Docker Swarm, which cannot keep a port to the server itself. If you deploy
an older copy of it with `docker stack deploy`, keep that copy and add `ORIGIN`, `ADDRESS_HEADER`
and `TRUSTED_PROXIES` to it.

## PM2

Install [Node and the app](#node-and-the-app) first, and PM2 with `npm install -g pm2`. PM2 runs
the app as the user who starts it, so log in as a normal user for the rest:

```bash
cd /srv/app
NODE_ENV=production HOST=127.0.0.1 ORIGIN=https://example.com \
ADDRESS_HEADER=x-forwarded-for TRUSTED_PROXIES=127.0.0.1 \
pm2 start build/index.js --name my-app --kill-timeout 35000
pm2 save
pm2 startup
```

`pm2 save` remembers the app with its settings. `pm2 startup` prints a command. Run that one as
`root`, and PM2 starts the app with the machine.

`--kill-timeout` is in milliseconds. Give it more when `SHUTDOWN_DELAY_MS` plus
`SHUTDOWN_TIMEOUT` is more than 30 seconds. Do not add `-i`. It starts
[separate servers](#several-cores-and-servers) on one port, and each page then misses the
messages of the others. Set `CLUSTER_WORKERS` instead.

For a new version swap the folders as [under systemd](#systemd), with `pm2 stop my-app` and
`pm2 start my-app`.

## Hosting platforms

A platform that builds the app from the repository usually looks for a `start` script and
runs it with npm. Give it this command instead, in its field for the start command:

```bash
node build
```

If it reads a `Procfile`, write:

```text
web: node build
```

- Name the Node version in `package.json`, for example `"engines": { "node": "24.x" }`. Only
  Node 22, 24 and 26 work.
- Set `ORIGIN` to the public address and `ADDRESS_HEADER=x-forwarded-for`.
- Leave `HOST` alone. The router of the platform comes from outside the container and does
  not reach a server on `127.0.0.1`.
- Set `TRUSTED_PROXIES` to the addresses of that router, if the platform names them. With
  `127.0.0.1` every visitor gets the address of the router. Without the setting the server
  believes the header from everybody, which is safe only if nobody can reach the app past
  the router.
- Ask how long the platform waits after the stop signal, and keep `SHUTDOWN_DELAY_MS` plus
  `SHUTDOWN_TIMEOUT` below it.

## The proxy

The [proxy page](./proxies.md) has a block to copy for nginx, Caddy, Apache, HAProxy and
Traefik. They fit the settings of this page. For the four copies of Compose take a block from
[Several servers](./proxies.md#several-servers) and name the ports 3000, 3001, 3002 and 3003 in it.

The app refuses request bodies of more than 512 KB, whatever the proxy lets through. If visitors
send larger files, add `BODY_SIZE_LIMIT=20M` to the settings of the app. On Windows, each upload
that the app does not read yet can then take that much memory, when a proxy or program on the same
machine sends it in pieces of 1 MB or more.

If you have no proxy yet, Caddy is the shortest way, because it gets the certificate itself. The
domain has to point to the server, and ports 80 and 443 have to be open.

```bash
apt-get install -y caddy
```

Replace what is in `/etc/caddy/Caddyfile` with the [block for Caddy](./proxies.md#caddy), write
your domain in place of `example.com`, and load it:

```bash
systemctl reload caddy
```

Then [check your setup](./proxies.md#check-your-setup). If you expect many thousands of
connections at once, look at the [limit of open files](./tuning.md#file-descriptor-limits) too.

## Start and stop

This is for you if you start the server in another way than above.

On a stop signal the server finishes its requests, runs your `shutdown` hook and sends
the open pages away with the advice to [come back spread over some
seconds](./environment.md#graceful-shutdown). Whatever starts the server has to do two
things for that:

- **Send the signal to the server itself.** Start it with `node build`, not with
  `npm start`. npm gives the signal to the shell that runs the script. In many images,
  `node:22-trixie-slim` for example, that shell ends without telling the server. All
  connections are then cut and the hook does not finish.
- **Wait long enough.** The server may take `SHUTDOWN_DELAY_MS` plus `SHUTDOWN_TIMEOUT`,
  by default 0 and 30 seconds. After its own time a supervisor kills the server. systemd
  waits 90 seconds unless told otherwise, `docker stop` 10 and PM2 1.6.

`"start": "exec node build"` in `package.json` is no general way out. The server then gets
the signal, but Ctrl+C in a terminal ends it without the shutdown, and Windows has no `exec`.

## Several cores and servers

One process uses one core for its connections. `CLUSTER_WORKERS=auto` starts one worker
per core, and the workers [pass messages on to each other](./clustering.md). With more than one
worker, `platform.publish()` needs [`{ seq: false }`](./clustering.md#websocket--clustering).

Separate processes, such as the copies of a Compose service or servers on two machines, do
not know each other. They need Redis or Postgres in between, for example through
[svelte-adapter-uws-extensions](https://github.com/lanteanio/svelte-adapter-uws-extensions).
[Several servers](./proxies.md#several-servers) has the proxy configuration and says how to
restart them one after the other.
