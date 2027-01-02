# Production image of the Go backend: one binary with the Vite frontend embedded.
# It keeps the contract of Dockerfile.standalone-infisical (environment variables,
# port 8080, /backend workdir, ./standalone-entrypoint.sh, scripts/export-assets.sh,
# UID 1001), so it is a drop-in for deployments and for tests/ (INFISICAL_TEST_IMAGE).
#
# Build from the repository root: docker build -f backend-go/Dockerfile . (or `make image`).
ARG POSTHOG_HOST=https://app.posthog.com
ARG POSTHOG_API_KEY=posthog-api-key
ARG INTERCOM_ID=intercom-id
ARG INFISICAL_CLI_VERSION=0.45.4

FROM node:26.15.1-trixie-slim AS frontend-builder
WORKDIR /app

COPY frontend/package.json frontend/package-lock.json ./
RUN npm ci --ignore-scripts

COPY /frontend .

ENV NODE_ENV production
ARG POSTHOG_HOST
ENV VITE_POSTHOG_HOST $POSTHOG_HOST
ARG POSTHOG_API_KEY
ENV VITE_POSTHOG_API_KEY $POSTHOG_API_KEY
ARG INTERCOM_ID
ENV VITE_INTERCOM_ID $INTERCOM_ID
ARG INFISICAL_PLATFORM_VERSION
ENV INFISICAL_PLATFORM_VERSION $INFISICAL_PLATFORM_VERSION
ENV VITE_INFISICAL_PLATFORM_VERSION $INFISICAL_PLATFORM_VERSION
ENV NODE_OPTIONS="--max-old-space-size=8192"

RUN npm run build

FROM golang:1.26-trixie AS backend-builder
WORKDIR /src

COPY backend-go/go.mod backend-go/go.sum ./
RUN go mod download

COPY backend-go/ .
COPY --from=frontend-builder /app/dist ./internal/platform/webui/dist

# GOFIPS140=v1.0.0 builds against the FIPS 140-3 validated Go Cryptographic Module (the production-fips target needs it).
ARG GOFIPS140=off
RUN GOFIPS140=$GOFIPS140 go build -trimpath -ldflags="-s -w" -o /out/infisical ./cmd/infisical
# The API-only image never serves the frontend, so its binary leaves the build out.
RUN GOFIPS140=$GOFIPS140 go build -trimpath -ldflags="-s -w" -tags nofrontend -o /out/infisical-api ./cmd/infisical

FROM debian:trixie-slim AS runtime

# ca-certificates and git serve secret scanning, openssh-client SSH dynamic secrets and certificates,
# smbclient (rpcclient) Windows account rotation, curl the health check, wget the ECS health check,
# bash scripts/export-assets.sh.
ARG INFISICAL_CLI_VERSION
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    bash \
    curl \
    wget \
    git \
    openssh-client \
    smbclient \
    && curl -1sLf 'https://artifacts-cli.infisical.com/setup.deb.sh' | bash \
    && test -n "$INFISICAL_CLI_VERSION" \
    && apt-get update && apt-get install -y --no-install-recommends infisical="$INFISICAL_CLI_VERSION" \
    && rm -rf /var/lib/apt/lists/*

RUN groupadd --system --gid 1001 nodejs \
  && useradd --system --uid 1001 --gid nodejs non-root-user

# Give non-root-user permission to update SSL certs
RUN chown -R non-root-user /etc/ssl/certs \
    && chmod -R u+rwx /etc/ssl/certs \
    && chown non-root-user /usr/sbin/update-ca-certificates \
    && chmod u+rx /usr/sbin/update-ca-certificates

ARG INFISICAL_PLATFORM_VERSION
ENV INFISICAL_PLATFORM_VERSION $INFISICAL_PLATFORM_VERSION
ENV HOST=0.0.0.0
# Where a mounted Thales Luna HSM client keeps Chrystoki.conf.
ENV ChrystokiConfigurationPath=/usr/safenet/lunaclient/

ARG DD_GIT_REPOSITORY_URL
ENV DD_GIT_REPOSITORY_URL $DD_GIT_REPOSITORY_URL
ARG DD_GIT_COMMIT_SHA
ENV DD_GIT_COMMIT_SHA $DD_GIT_COMMIT_SHA

LABEL org.opencontainers.image.title="Infisical"
LABEL org.opencontainers.image.description="Open-source secret management platform"
LABEL org.opencontainers.image.url="https://infisical.com"
LABEL org.opencontainers.image.documentation="https://infisical.com/docs"
LABEL org.opencontainers.image.source="https://github.com/Infisical/infisical"
LABEL org.opencontainers.image.vendor="Infisical"
LABEL org.opencontainers.image.licenses="MIT"
LABEL org.opencontainers.image.base.name="debian:trixie-slim"
LABEL org.opencontainers.image.version="${INFISICAL_PLATFORM_VERSION}"
LABEL org.opencontainers.image.revision="${DD_GIT_COMMIT_SHA}"

# API only on port 4000 without the frontend, the contract of backend/Dockerfile:
# docker build -f backend-go/Dockerfile --target backend .
FROM runtime AS backend

WORKDIR /app
COPY --from=backend-builder /out/infisical-api ./infisical

ENV PORT 4000

HEALTHCHECK --interval=10s --timeout=3s --start-period=10s \
    CMD curl -fsS "http://localhost:${PORT:-4000}/api/status" > /dev/null || exit 1

EXPOSE 4000

USER 1001

CMD ["/app/infisical"]

FROM runtime AS standalone

ARG POSTHOG_API_KEY
ENV POSTHOG_API_KEY=$POSTHOG_API_KEY
ARG INTERCOM_ID=intercom-id
ENV INTERCOM_ID=$INTERCOM_ID

WORKDIR /backend
COPY --from=backend-builder /out/infisical ./infisical
COPY backend-go/standalone-entrypoint.sh ./standalone-entrypoint.sh
COPY backend-go/scripts/export-assets.sh ./scripts/export-assets.sh
# The binary serves its embedded copy; this one is what scripts/export-assets.sh uploads to a CDN.
COPY --from=frontend-builder /app/dist ./frontend-build

ENV PORT 8080
ENV HTTPS_ENABLED false
ENV NODE_ENV production
ENV STANDALONE_BUILD true
ENV STANDALONE_MODE true
ENV TELEMETRY_ENABLED true

HEALTHCHECK --interval=10s --timeout=3s --start-period=10s \
    CMD curl -fsS "http://localhost:${PORT:-8080}/api/status" > /dev/null || exit 1

EXPOSE 8080
EXPOSE 443

# Use numeric UID so Kubernetes can verify the image runs as non-root
USER 1001

CMD ["./standalone-entrypoint.sh"]

# The contract of Dockerfile.fips.standalone-infisical. Build with --build-arg GOFIPS140=v1.0.0
# (`make image-fips`) so the frozen validated module is linked; fips140=on runs it in FIPS mode.
FROM standalone AS production-fips

ENV FIPS_ENABLED=true
ENV GODEBUG=fips140=on

FROM standalone AS production
