# ── Multistage build: compile → distroless runtime ──
# The builder runs on the build machine's own platform and cross-compiles for the target one, so
# an arm64 image builds on an amd64 host without emulation: the runtime stage only copies files.
# kaniko ignores `--platform` here, so CI passes BUILDER as the image's amd64 digest instead.
# The default is the multi-platform index digest of `denoland/deno:alpine-2.9.7`, so BuildKit still
# picks the build machine's platform; CI's amd64 digest is an entry of this index.
ARG BUILDER=denoland/deno:alpine-2.9.7@sha256:8ce780168429c4bf5962652e6cbea3fd45254ae902069e90585fb33f74c56968
FROM --platform=$BUILDPLATFORM ${BUILDER} AS builder

WORKDIR /app
COPY . .

# Compile to a static binary for the image's platform. BuildKit and kaniko set TARGETARCH:
# `docker build` gives the host's, `--platform` or kaniko's `--custom-platform` another.
# The permissions are the narrow ones docs/self-hosting.md teaches, compiled into the binary.
# --allow-net stays open: the CalDAV host is known only when the container runs. --allow-env lists
# exactly the settings the code reads (docs_test.ts checks it). --allow-read/--allow-write=/data:
# the OAuth store's Deno KV file and its journal; an OAUTH_KV_PATH outside /data is refused.
# --unstable-kv: the OAuth store is Deno KV.
# --frozen: the build fails when deno.lock does not match deno.jsonc, instead of resolving afresh.
ARG TARGETARCH
RUN case "$TARGETARCH" in \
    amd64) target=x86_64-unknown-linux-gnu ;; \
    arm64) target=aarch64-unknown-linux-gnu ;; \
    *) echo "unsupported TARGETARCH: $TARGETARCH" >&2; exit 1 ;; \
  esac && \
  deno compile --unstable-kv --frozen \
    --allow-net \
    --allow-env=CALDAV_URL,CALDAV_SERVER_URL,CALDAV_USERNAME,CALDAV_PASSWORD,CALDAV_ALLOW_HTTP,CALDAV_MCP_TOOLS,CALDAV_MCP_TIME_ZONE,HOST,PORT,LOG_LEVEL,MCP_BEARER_TOKEN,ALLOW_BEARER_TOKEN_WITH_OAUTH,TRUSTED_PROXIES,PUBLIC_URL,OWNER_PASSWORD_HASH,AUTH_PEPPER,OAUTH_KV_PATH \
    --allow-read=/data --allow-write=/data \
    --target "$target" \
    --output /tmp/caldav-mcp \
    main.ts && \
  mkdir /tmp/data

# ── Runtime: distroless, as the image's non-root user ──
# gcr.io/distroless/cc-debian12:nonroot, pinned by its multi-platform index digest so each
# platform's build gets its own base.
FROM gcr.io/distroless/cc-debian12:nonroot@sha256:9dac0a79194e45a7da0158a9c6da57b217585af0786db3845d1f0ec1a0dd182f

COPY --from=builder /tmp/caldav-mcp /usr/local/bin/caldav-mcp
# distroless has no shell to mkdir with: copy an empty /data owned by nonroot (uid 65532), so a new
# volume mounted there starts writable. A volume written by an older, root image needs a chown once
# (docs/self-hosting.md, "Upgrading from 2.0.0 or older").
COPY --from=builder --chown=65532:65532 /tmp/data /data
# Numeric, so runtimes that check for a non-root user (Kubernetes runAsNonRoot) can verify it.
USER 65532:65532

# Inside a container the server must listen on all interfaces; the port is published by Docker.
ENV HOST=0.0.0.0
EXPOSE 3000
# With OAuth on, grants and tokens live in /data/oauth.kv (OAUTH_KV_PATH): mount a writable volume.
VOLUME /data

ENTRYPOINT ["caldav-mcp"]
CMD ["--http"]
