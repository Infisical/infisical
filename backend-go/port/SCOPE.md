# Deferred scope

Decided with the product owner: providers with few users and heavy third-party setup are not ported in
the first Go release. `units.json` notes list exactly which providers are in and out; they override any
prompt that says "all providers".

For a deferred provider, keep its enum value and schema so existing rows still list, read and delete
normally, and make create, update, lease/rotate return 400 `BadRequest` with the message
`"<Provider> is not supported in this version"`. Never drop or rewrite a deferred provider's rows.

## Secret syncs

Kept: aws-parameter-store, aws-secrets-manager, azure-key-vault, azure-app-configuration, azure-devops, gcp,
github, gitlab, hc-vault, vercel, netlify, cloudflare-pages, cloudflare-workers, terraform-cloud, heroku,
render, railway, flyio, digital-ocean-app-platform, 1password, external-infisical, bitbucket, circleci, supabase.

Deferred: azure-entra-id-scim, buildkite, camunda, checkly, cloud66, cloudflare-secrets-store, convex,
coolify, databricks, daytona, devin, hasura-cloud, humanitec, jenkins, keeper, laravel-forge, northflank,
octopus-deploy, ona, ovh, portainer, qovery, rundeck, snowflake, spacelift, teamcity, travis-ci, trigger-dev,
windmill, zabbix, chef, oci-vault.

## App connections

Kept: every connection a kept sync, rotation or dynamic secret needs (AWS, Azure Key Vault / App
Configuration / DevOps / Client Secrets / Entra ID, GCP, GitHub, GitHub Radar, GitLab, HashiCorp Vault,
Vercel, Netlify, Cloudflare, Terraform Cloud, Heroku, Render, Railway, Fly.io, DigitalOcean, 1Password,
External Infisical, Bitbucket, CircleCI, Supabase, Postgres, MySQL, MSSQL, OracleDB, Redis, MongoDB, LDAP,
SSH), the certificate ones (ADCS, Azure ADCS, Azure DNS), and Anthropic/OpenAI.

Deferred: every other provider (e.g. Auth0, Okta, Buildkite, Camunda, Checkly, Chef, Cloud 66, Convex,
Coolify, Databricks, Datadog, Daytona, DBT, DigiCert, DNS Made Easy, Doppler, F5 BIG-IP, GoDaddy, and the
deferred sync/rotation/dynamic-secret providers above). The generic app-connection routes (list, options,
get by id/name, delete) must still work for rows of a deferred provider.

## Standing rule (all units)

An integration (provider, vendor API, driver, EDR, account type) with no mature Go library is deferred, not
hand-built, using the deferred-provider behavior above. List every such deferral in your unit summary. Core
platform behavior (auth, permissions, secrets, certificates, projects, orgs, approvals) is never deferred.

## PAM

Kept account types: SSH, Postgres, CockroachDB, MySQL, MSSQL, OracleDB, MongoDB, Redis, Kubernetes, AWS IAM,
GCP service account, Azure CLI.

Deferred: Snowflake, ClickHouse, Windows, Windows AD account types; device posture EDR providers
(SentinelOne). Folders, accounts, templates, memberships, approvals, sessions and recordings for kept types
are in scope.

## Instance admin (signup) for parity checks

`POST /api/v1/admin/signup`, bootstrap and the other `/api/v1/admin/*` routes are being ported on branch
`go-port/instance-admin`. If signup returns 404 on Go during your same-request check, merge
`origin/go-port/instance-admin` into your branch first (do not re-port admin routes in your unit).
