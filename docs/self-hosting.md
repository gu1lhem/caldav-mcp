# Self-hosting

Designed for homelab deployments. Tested with Stalwart and Radicale. caldav-mcp signs in with HTTP
Basic auth only, so a server set to Digest auth, such as Baïkal by default, needs Basic turned on.

## Compile to binary (recommended)

```bash
deno compile --unstable-kv --allow-net \
  --allow-env=CALDAV_URL,CALDAV_SERVER_URL,CALDAV_USERNAME,CALDAV_PASSWORD,CALDAV_ALLOW_HTTP,CALDAV_MCP_TOOLS,CALDAV_MCP_TIME_ZONE,HOST,PORT,LOG_LEVEL,MCP_BEARER_TOKEN,ALLOW_BEARER_TOKEN_WITH_OAUTH,TRUSTED_PROXIES,PUBLIC_URL,OWNER_PASSWORD_HASH,AUTH_PEPPER,OAUTH_KV_PATH \
  --allow-read=/data --allow-write=/data \
  --output caldav-mcp jsr:@spy4x/caldav-mcp@3.0.0
./caldav-mcp                 # stdio (for MCP clients)
./caldav-mcp --http          # HTTP on 127.0.0.1:3000; needs MCP_BEARER_TOKEN, set HOST to listen elsewhere
```

The permissions are compiled into the binary. `--allow-net` lets it listen on its port and reach
your CalDAV server; name both (`--allow-net=cal.example.com,127.0.0.1:3000`) if you know them when
you compile. `--allow-env` lists the settings in [configuration.md](configuration.md).
`--unstable-kv`, `--allow-read=/data` and `--allow-write=/data` are needed only for OAuth, which
keeps its tokens in Deno KV at `OAUTH_KV_PATH` (default `/data/oauth.kv`); put a different path in
both flags if you change it.

## Docker

Every release is published to Docker Hub as `antonshubin/caldav-mcp`, tagged with its version
(and `latest`). It starts in HTTP mode on port 3000. From 2.0.0 on, releases run on both `amd64` and
`arm64` (a Raspberry Pi, say), and `docker pull` picks your machine's; 1.6.0 and older are `amd64`
only. `docker build .` builds for the machine it runs on.

```bash
docker pull antonshubin/caldav-mcp:3.0.0
```

```yaml
services:
  caldav-mcp:
    image: antonshubin/caldav-mcp:3.0.0
    container_name: caldav-mcp
    restart: unless-stopped
    environment:
      - CALDAV_URL=http://radicale:5232
      # http: is refused unless allowed; fine here, on the private container network only.
      - CALDAV_ALLOW_HTTP=true
      - CALDAV_USERNAME=${CALDAV_USERNAME}
      - CALDAV_PASSWORD=${CALDAV_PASSWORD}
      - MCP_BEARER_TOKEN=${MCP_BEARER_TOKEN}
    mem_limit: 64M
    cpus: 0.1
    networks:
      - proxy
```

The snippet publishes no port: your reverse proxy reaches the server over the `proxy` network and
handles TLS. Without a proxy on that network, add `ports: ["127.0.0.1:3000:3000"]` so only this
machine reaches the plain-http port; never publish `3000:3000`, which opens it on every interface.

The image runs as the non-root user `nonroot` (uid 65532), and its `/data` belongs to that user.
After 3.0.0, the image is compiled with the same narrow permissions as the binary above, with
`--allow-net` open since your CalDAV host is not known when it is built: it reads only the settings
in [configuration.md](configuration.md) and files only under `/data`, so an `OAUTH_KV_PATH` must
stay under `/data`.

### Upgrading from 2.0.0 or older

Older images ran as root, so a `/data` volume they wrote belongs to root, and the new image cannot
open its OAuth store and refuses to start. Hand the volume to uid 65532 once, with the server
stopped (`docker volume ls` shows the volume's name; Compose prefixes it with the project's):

```bash
docker run --rm -v caldav-mcp-data:/data busybox:1.37 chown -R 65532:65532 /data
```

From 3.0.0, an `MCP_BEARER_TOKEN` shorter than 32 characters stops the server at start; make a new
one with `openssl rand -base64 32`. `list_calendars` now answers `{ "calendars": [...] }` instead of
a bare list.

## Systemd (bare metal)

```bash
# Install binary (no OAuth here; the flags for OAuth are below the unit)
sudo deno compile --allow-net=localhost:5232,127.0.0.1:3000 \
  --allow-env=CALDAV_URL,CALDAV_SERVER_URL,CALDAV_USERNAME,CALDAV_PASSWORD,CALDAV_ALLOW_HTTP,CALDAV_MCP_TOOLS,CALDAV_MCP_TIME_ZONE,HOST,PORT,LOG_LEVEL,MCP_BEARER_TOKEN,ALLOW_BEARER_TOKEN_WITH_OAUTH,TRUSTED_PROXIES,PUBLIC_URL,OWNER_PASSWORD_HASH,AUTH_PEPPER,OAUTH_KV_PATH \
  --output /usr/local/bin/caldav-mcp jsr:@spy4x/caldav-mcp@3.0.0

# Secrets: a file only root can read; systemd reads it before the server starts
sudo install -m 600 -o root -g root /dev/null /etc/caldav-mcp.env
sudoedit /etc/caldav-mcp.env

# Systemd service
sudo tee /etc/systemd/system/caldav-mcp.service > /dev/null << 'EOF'
[Unit]
Description=caldav-mcp server
After=network.target

[Service]
ExecStart=/usr/local/bin/caldav-mcp --http
# Secrets (CALDAV_PASSWORD, MCP_BEARER_TOKEN, AUTH_PEPPER…) live in this 0600 file, never here:
# unit files are readable by every local account.
EnvironmentFile=/etc/caldav-mcp.env
Environment=CALDAV_URL=http://localhost:5232
# http: is refused unless allowed; fine here, since the request never leaves this machine.
Environment=CALDAV_ALLOW_HTTP=true
Environment=PORT=3000
# With OAuth on, its store lives in the state directory, the one place the server may write.
# The real path: with DynamicUser, /var/lib/caldav-mcp is a symlink, and Deno KV will not open a
# database through one.
Environment=OAUTH_KV_PATH=/var/lib/private/caldav-mcp/oauth.kv
# A throwaway unprivileged user per run, a read-only system, no way to gain privileges.
DynamicUser=yes
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
StateDirectory=caldav-mcp
Restart=always
MemoryMax=64M
CPUQuota=10%

[Install]
WantedBy=multi-user.target
EOF

sudo systemctl enable --now caldav-mcp
```

`/etc/caldav-mcp.env` holds one `NAME=value` per line:

```ini
CALDAV_USERNAME=user
CALDAV_PASSWORD=pass
MCP_BEARER_TOKEN=<token>
```

For OAuth, compile with `--unstable-kv --allow-read=/var/lib/private/caldav-mcp
--allow-write=/var/lib/private/caldav-mcp` and add `PUBLIC_URL`, `OWNER_PASSWORD_HASH` and
`AUTH_PEPPER` to the file. systemd creates the directory (`StateDirectory=`) and gives it to the
service's user.
