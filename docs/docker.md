# Deploying with Docker

[Package overview](../README.md) | [Public entry points](./entry-points.md)

uWebSockets.js is a native C++ addon, so your Docker image needs to match the platform it was compiled for. Build inside the container to be safe.

```dockerfile
FROM node:22-trixie-slim AS build

# The pinned HTTPS archive needs no Git client or native compiler.

WORKDIR /app

COPY package*.json ./
RUN npm ci

COPY . .
RUN npm run build

# Runtime stage - keep the same glibc >= 2.38 family as the build stage.
FROM node:22-trixie-slim

WORKDIR /app
COPY --from=build /app/build build/
COPY --from=build /app/node_modules node_modules/
COPY package.json .

EXPOSE 3000
CMD ["node", "build"]
```

Set a restart policy. With `CLUSTER_WORKERS` start the container with
`docker run --init` as well (`init: true` in Compose), so the server is not
process 1 and can [end itself](./clustering.md#diagnose-worker-startup) with
`SIGKILL` when a worker hangs. Without it the server aborts in that case, with
exit code 139 and a native stack trace.

With TLS:

```dockerfile
CMD ["sh", "-c", "SSL_CERT=/certs/cert.pem SSL_KEY=/certs/key.pem exec node build"]
```

`exec` puts the server in the place of the shell. Without it the shell keeps the stop signal,
and the container is killed [without a shutdown](./deployment.md#start-and-stop).

With environment variables:

```bash
docker run -p 3000:3000 --stop-timeout 45 \
  -e PORT=3000 \
  -e ORIGIN=https://example.com \
  -e ADDRESS_HEADER=x-forwarded-for \
  -e TRUSTED_PROXIES=172.17.0.1 \
  my-app
```

`docker stop` kills the server after 10 seconds, but a shutdown may take 30 (`SHUTDOWN_TIMEOUT`).
`--stop-timeout 45` gives it that time. In Compose it is `stop_grace_period: 45s`, as in the
[example](./deployment.md#docker-compose).

Set `TRUSTED_PROXIES` to the address or CIDR of the proxy container or bridge gateway that connects to the app.

> **Important:** Use Debian Trixie or Ubuntu 24.04+ based images (glibc >= 2.38). Bookworm-based images (`node:*-slim`, `node:*-bookworm`) ship glibc 2.36 which is too old for uWebSockets.js. Don't use Alpine either - uWebSockets.js binaries are compiled against glibc, not musl.
