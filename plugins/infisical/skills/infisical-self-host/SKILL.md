---
name: infisical-self-host
description: Deploy and configure a self-hosted Infisical instance with Docker Compose, Helm (Kubernetes), and required environment variables (ENCRYPTION_KEY, AUTH_SECRET, Postgres, Redis). For running Infisical itself. Not for using Infisical as a secrets client (infisical-cli / infisical-sdk) or MCP setup (infisical-mcp).
---

# Self-host Infisical

Overview: https://infisical.com/docs/self-hosting/overview

Infisical needs PostgreSQL and Redis. It is stateless; back up `ENCRYPTION_KEY` and the database. Losing `ENCRYPTION_KEY` means encrypted secrets cannot be decrypted.

## Required configuration

| Variable | Purpose |
|----------|---------|
| `ENCRYPTION_KEY` | Encrypts secrets at rest. Generate before first start; rotate only via the documented rotation guide afterward. Prefer `openssl rand -base64 32` (v0.167.18+); older images may need `openssl rand -hex 16`. |
| `AUTH_SECRET` | Session/JWT signing. `openssl rand -base64 32`. |
| `POSTGRES_PASSWORD` / `DB_CONNECTION_URI` | PostgreSQL. Prefer hex passwords in Compose samples so `/` does not break URIs. |
| Redis | Set `REDIS_URL`, or Sentinel/Cluster equivalents. Use eviction policy `noeviction`. |
| `SITE_URL` | Public URL clients use to reach the instance. |

Full list: https://infisical.com/docs/self-hosting/configuration/envars

## Docker Compose (single host)

From the docs:

```bash
curl -o docker-compose.prod.yml \
  https://raw.githubusercontent.com/Infisical/infisical/main/docker-compose.prod.yml

curl -o .env \
  https://raw.githubusercontent.com/Infisical/infisical/main/.env.example

chmod 600 .env

sed -i.bak \
  -e "s|^ENCRYPTION_KEY=.*|ENCRYPTION_KEY=$(openssl rand -base64 32)|" \
  -e "s|^AUTH_SECRET=.*|AUTH_SECRET=$(openssl rand -base64 32)|" \
  -e "s|^POSTGRES_PASSWORD=.*|POSTGRES_PASSWORD=$(openssl rand -hex 32)|" \
  .env && rm .env.bak

docker compose -f docker-compose.prod.yml up -d
docker compose -f docker-compose.prod.yml ps
curl -s http://localhost:80/api/status | head -c 100
```

Open `http://localhost:80`. The first user to sign up becomes the instance administrator.

Minimum resources (docs): 2 CPU / 4 GB RAM (4 CPU / 8 GB recommended). Compose is for POC/small deployments; use Kubernetes for HA.

Docs: https://infisical.com/docs/self-hosting/deployment-options/docker-compose

Quick local clone alternative (from the project README):

```bash
git clone https://github.com/Infisical/infisical && cd infisical
cp .env.example .env
docker compose -f docker-compose.prod.yml up
```

## Kubernetes (Helm)

```bash
kubectl create namespace infisical
kubectl config set-context --current --namespace=infisical

helm repo add infisical-helm-charts \
  'https://dl.cloudsmith.io/public/infisical/helm-charts/helm/charts/'
helm repo update
```

Proof-of-concept secrets (chart can provision in-cluster Postgres/Redis):

```bash
kubectl create secret generic infisical-secrets \
  --namespace infisical \
  --from-literal=AUTH_SECRET="$(openssl rand -base64 32)" \
  --from-literal=ENCRYPTION_KEY="$(openssl rand -base64 32)" \
  --from-literal=SITE_URL="http://localhost"
```

Production: point at managed Postgres/Redis and set `SITE_URL` to your public HTTPS URL; store `ENCRYPTION_KEY` outside the cluster as well.

Install:

```bash
helm upgrade --install infisical infisical-helm-charts/infisical-standalone \
  --namespace infisical \
  --values values.yaml
```

Example `values.yaml` fields from the docs: image repository `infisical/infisical`, `replicaCount`, ingress `hostName`, optional bundled nginx (`ingress.nginx.enabled`). Pin image tags in production; avoid `latest`.

Docs: https://infisical.com/docs/self-hosting/deployment-options/kubernetes-helm

## Operational notes

- Replace sample secrets before first boot; do not commit `.env`.
- Redis is required for queues and locks, not only caching.
- For FIPS, use the separate `infisical/infisical-fips` image and related Enterprise guidance.
- After upgrades, review [upgrade impact](https://infisical.com/docs/self-hosting/guides/upgrading-infisical) and the Upgrade Tool at https://upgrade.infisical.com/.
