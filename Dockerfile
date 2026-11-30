# ── Multistage build: compile → distroless runtime ──
# The builder runs on the build machine's own platform and cross-compiles for the target one, so
# an arm64 image builds on an amd64 host without emulation: the runtime stage only copies files.
# kaniko ignores `--platform` here, so CI passes BUILDER as the image's amd64 digest instead.
ARG BUILDER=denoland/deno:alpine-2.9.7
FROM --platform=$BUILDPLATFORM ${BUILDER} AS builder

WORKDIR /app
COPY . .

# Compile to a static binary for the image's platform. BuildKit and kaniko set TARGETARCH:
# `docker build` gives the host's, `--platform` or kaniko's `--custom-platform` another.
# --unstable-kv: the OAuth store is Deno KV.
# --frozen: the build fails when deno.lock does not match deno.jsonc, instead of resolving afresh.
ARG TARGETARCH
RUN case "$TARGETARCH" in \
    amd64) target=x86_64-unknown-linux-gnu ;; \
    arm64) target=aarch64-unknown-linux-gnu ;; \
    *) echo "unsupported TARGETARCH: $TARGETARCH" >&2; exit 1 ;; \
  esac && \
  deno compile -A --unstable-kv --frozen \
    --target "$target" \
    --output /tmp/caldav-mcp \
    main.ts && \
  mkdir /tmp/data

# ── Runtime: distroless, as the image's non-root user ──
FROM gcr.io/distroless/cc-debian12:nonroot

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
