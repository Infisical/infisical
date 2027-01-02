# AGENTS.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

This is the **backend** package of the Infisical monorepo — a Fastify 4 API server with TypeScript, PostgreSQL via Knex, and BullMQ queues.

The backend code quality guide is imported below, so it is always in context for work in this package. **Check every change against it, whatever the change is, before calling the task done.** This file covers _where_ code goes and _which_ pattern to follow; the quality guide covers the minimum any implementation has to handle. It is a deliberately non-exhaustive floor, so the topics it happens to cover are not a filter for whether it applies.

@CODE_QUALITY.md

## Essential Commands

All commands run from the `backend/` directory:

- `npm run dev` — start dev server with tsx watch + pino-pretty logging (`dev:docker` is the same with the debugger on 9229)
- `npm run build` — production build via tsdown (`tsdown.config.ts`) with sourcemaps
- `npm run lint:fix` — Oxlint autofix, then Oxfmt formatting (`npm run lint` checks both without writing, as CI does)
- `npm run type:check` — TypeScript 7 (native compiler) check
- `make reviewable-api` (from repo root) — runs `lint:fix` + `type:check` (run before PRs)

The backend runs on Node 26. TypeScript files run directly through tsx (dev server, scripts, the
`*-dev` knex commands, and the e2e environment's migration loading); there is no ts-node.

### Build (tsdown)

`tsdown` compiles every module to its own `dist/**/*.mjs` (unbundled ESM) and rewrites `@app/*` to
relative paths itself. Invariants that a config change can silently break:

- **The output extension stays `.mjs`.** knex records each migration's file name, extension included, in
  `infisical_migrations`, so production rows are `*.mjs`. A different extension makes every applied
  migration look unknown and the boot check refuses to start.
- **`main` stays the first entry, and entry paths stay absolute.** Rolldown orders each file's imports by
  execution order, walking entries in order; a glob that sorts another entry ahead of `main` hoists its
  imports above the telemetry instrumentation. Object entries ignore `root`, so relative paths nest every
  other module under `dist/src/`.
- **Rolldown reorders imports, even within one file.** Never rely on import order for a global side effect
  that another package needs; import it explicitly where it is needed (see `reflect-metadata` in
  `lib/crypto/pqc/pqc-algorithm.ts`).
- **`deps.onlyBundle: []` fails the build if a `node_modules` package would be inlined.** That means
  `src/` imports a package that `package.json` does not declare; declare it instead of loosening the guard.

### Testing

Run both suites from the repo root, which is the same entry point CI uses:

- `make test-api-unit` — unit tests matching `./src/**/*.test.ts`
- `make test-api-e2e` — e2e tests matching `./e2e-test/**/*.spec.ts`
- `make test-api-e2e SPEC=<pattern>` — narrow to one spec, e.g. `SPEC=secret-sync`
- `make test-api-integration`: `./src/**/*.integration-test.ts` (see `src/domains/AGENTS.md`). Runs on the host,
  not the FIPS image, since Testcontainers needs Docker. `SPEC=` works the same
- `make up-rotation-databases` — start the databases the secret rotation specs need, required
  only for a full run (`docker-compose.e2e-dbs.yml`, and the Oracle image is large)
- `make down-test-suite-containers` — stop everything when finished

The secret rotation specs reach their databases by compose service name, so
`docker-compose.e2e-dbs.yml` pins the same compose project as the test stack and shares its
network. Without `make up-rotation-databases`, those specs fail on connection; the rest pass.

Both run inside the FIPS image (`Dockerfile.dev.fips`), which carries the native dependencies
the suites need (SoftHSM2, the Oracle client, the FIPS OpenSSL build) and pins the Node
version, so the host's does not matter. `docker-compose.test.yml` declares the image,
environment, mounts and services; `src`, `e2e-test` and both vitest configs are mounted, so
editing a test needs no rebuild but changing `package.json` or `tsconfig.json` does.

**`npm run test:e2e` directly is possible but destructive if misconfigured.** The Vitest
environment runs `DROP SCHEMA public CASCADE` on whatever database `.env.test` points at,
before every run. Copy `.env.test.example`, which targets the throwaway stack, and start it
with `make up-test-suite-containers`. Never point it at the dev database.

Unit tests go next to source as `*.test.ts` and test pure functions with Vitest globals (`describe`, `test`, `expect`).

E2E tests live in `e2e-test/routes/`. The custom Vitest environment (`e2e-test/vitest-environment-knex.ts`) bootstraps a full server with DB, Redis, and encryption. Tests use injected globals: `testServer` (Fastify instance), `jwtAuthToken` (pre-authenticated JWT). Use `testServer.inject()` for HTTP assertions. Test helpers in `e2e-test/testUtils/` provide CRUD wrappers for secrets, folders, and secret imports. See `e2e-test/routes/v1/org.spec.ts` for a representative e2e test.

#### Every API change gets a blackbox test plan

Before implementing any change to the API (a new or changed route, status code, error message, response
shape, mail, third-party call, or a queue or cron effect a client can observe), plan what it needs in the
root [`tests/`](../tests/AGENTS.md) suite, the Go blackbox tests that call a real Infisical over HTTP, and
put that list in the plan: which tests under `tests/suites/<product or area>/` (or `tests/suitesisolated/`
when the change writes instance-wide state) to add or update, the actor each
claim is about, and the rejection cases (each also checking nothing changed). Read `tests/AGENTS.md`
first.

- Split by what the test needs: client-observable behaviour goes in `tests/`; anything needing our
  Postgres or Redis, an internal service, or a mocked module goes in `e2e-test/`; pure functions get unit
  tests.

#### Writing e2e tests with `testUtils`

**Build test state with the helpers in `e2e-test/testUtils/`, not by hand.** Before writing a
`testServer.inject` call or a `testDb` insert to set something up, check `testUtils/` for a helper
that already does it. If none exists, add one there rather than a local helper in the spec: two
specs had each written their own `createTargetUser` before `testUtils/users.ts` existed, and every
copy drifts on its own.

- **Isolate each test.** `createIsolatedOrgAndProject` (`fixtures.ts`) gives a test its own org and
  project, a token scoped to it, and a `cleanup` that deletes the org. Prefer it over the shared
  `seedData1` org and project, whose state leaks between tests and files.
- **Don't lean on the seed user as a participant.** When a test needs someone other than the caller
  (a recipient, a member, a target), create them with `createUser` and `addUserMembership`
  (`users.ts`). Those write rows directly because signup needs SRP, so the user can be named but
  cannot log in.
- **Go through the API for everything else**, with the domain helpers (`secrets.ts`, `folders.ts`,
  `alerts.ts`, `reminders.ts`, `identities.ts`, ...). Write a helper with `request()` (`request.ts`)
  so a call is sent when made and a caller can `.expect()` a non-200 or take the `.raw()` response.
- **Assert on outcomes a user would see**: an API response, an email in `testSmtp`, a message at a
  fake destination. Read `testDb` only when the API cannot show the thing under test (eg an alert
  orphaned by a cascade), and say why in a comment.
- **Wait with `pollUntil`** (`poll.ts`) for anything asynchronous, never a fixed sleep.
- **Run background jobs on demand** through a pass-through wrapper in `e2e-test/fakes/` (eg
  `reminder-queue.ts` and `events-module.ts`, driven by `runDailyReminders` in `reminders.ts`).

#### Faking a third-party provider

**Never add test-only code to `src/`** — no test-mode enum members, no lookup map entries, no
`isTestMode` branches. Replace the module instead, from `test.alias` in
`vitest.e2e.config.mts`, with a double under `e2e-test/fakes/`. Production code stays unaware
a fake exists. `e2e-test/fakes/aws-parameter-store-sync-fns.ts` and its connection counterpart
are the worked examples, and the License domain's `./default-features` alias is the precedent.

Four things decide whether this works:

- **Alias the narrowest specifier.** Entries match the import string, so aliasing one a single
  file imports (a barrel's `./x-fns` re-export) swaps that seam and leaves the constants,
  schemas, types, router and lookup maps real.
- **`test.alias` must stay an array.** Vite's `mergeAlias` concatenates arrays with
  `test.alias` first, but merges two objects, where the generic `@app` prefix matches before a
  specific `@app/...` entry and the fake silently stops applying with no error.
- **Re-export whatever you do not replace.** The alias swaps the whole module, so an export you
  omit stops existing for every importer of it.
- **Assert the fake still matches.** Nothing otherwise checks it against the module it
  replaces. Export an assignment typed as `Pick<typeof RealModule, …>` so a signature change
  fails type-checking rather than leaving the fake quietly wrong.

A fake must reproduce the contract under test, not merely record its input. The Parameter Store
fake reimplements the real reconciliation rules (skip empty writes, delete absent keys unless
deletion is disabled, respect the key schema), because those rules are the behavior the specs
exist to pin.

#### FIPS test image and the prebuilt toolchain

CI (`.github/workflows/run-backend-tests.yml`) runs the e2e suite inside a FIPS image built
from `Dockerfile.dev.fips`. The expensive, rarely-changing parts of that image (SoftHSM2,
Oracle Instant Client, the FIPS OpenSSL 3.1.2 build and the PQC OpenSSL 3.5.9 build) live in
**`Dockerfile.fips-toolchain`**, which is published to
`ghcr.io/infisical/backend-fips-toolchain` for amd64 and arm64 by
`.github/workflows/publish-fips-toolchain.yml` on pushes to `main`.

`Dockerfile.dev.fips` consumes it via the `TOOLCHAIN_IMAGE` build arg, so CI and local dev
pull the toolchain instead of spending ~15min compiling it. Consequences worth knowing:

- **Editing `Dockerfile.fips-toolchain` is expensive.** CI pins the image by the content hash
  of that file, so a PR touching it has no published tag and rebuilds from source (the old,
  slow path). It publishes once the PR lands on `main`. Keep app-level changes in
  `Dockerfile.dev.fips`.
- **Don't add `cache-to: type=gha` back to the image build.** GHA cache is PR-scoped (so it
  never hits on a PR's first run) and the repo's 10GB cache budget is already full; writing
  image blobs there evicts the `node_modules` caches of every workflow.
- **The published image is an internal CI build cache, not a supported artifact.** It is
  public only so CI and local dev can pull it; it carries no support or compatibility
  guarantee. It is _not_ the FIPS product image; that one is `infisical/infisical-fips`,
  built from `Dockerfile.fips.standalone-infisical`. OCI labels on the image say the same.
- **Keep every third-party fetch pinned and checksummed.** SoftHSM2 is pinned to a commit
  SHA (tags are mutable); both OpenSSL tarballs and the Oracle Instant Client zip are
  SHA256-verified; the Infisical CLI apt package is version-pinned. Oracle Instant Client
  is redistributed under the Oracle Free Distribution, Hosting, and Use Terms, which
  require the license to travel with it, so `/opt/oracle/instantclient_23_26/BASIC_LICENSE`
  must not be removed.

##### Building the dev stack without GHCR

`docker compose -f docker-compose.dev.yml build backend` pulls the toolchain from GHCR by
default. If GHCR is down, the package is private, you're offline, or you're iterating on the
toolchain itself, build it locally once and point the compose build at it:

```bash
# 1. Build the toolchain from source (~15min, or ~2min if your layer cache is warm)
docker build -f backend/Dockerfile.fips-toolchain -t fips-toolchain:local backend

# 2. Prefer .env, so it survives every compose invocation (see the warning below)
echo 'TOOLCHAIN_IMAGE=fips-toolchain:local' >> .env

# ...or pass it per-invocation. Both forms work but are easy to forget:
TOOLCHAIN_IMAGE=fips-toolchain:local docker compose -f docker-compose.dev.yml build backend
docker compose -f docker-compose.dev.yml build --build-arg TOOLCHAIN_IMAGE=fips-toolchain:local backend
```

**Use `.env` rather than a one-off env var.** The documented start command in
`docs/contributing/platform/developing.mdx` is `up --build`, which rebuilds the backend and
re-resolves the `TOOLCHAIN_IMAGE` default, so a per-invocation override silently stops
applying and you're back to a failing GHCR pull. Compose interpolates the project `.env` for
every invocation, so putting it there sticks.

Notes:

- Step 1 is only needed once per change to `Dockerfile.fips-toolchain`. The local tag name is
  arbitrary; it just has to match what you point `TOOLCHAIN_IMAGE` at.
- An already-built `backend` image keeps working if GHCR is unreachable, as long as you don't
  pass `--build`. This only bites on a rebuild.
- This is not an offline story. The toolchain build itself still fetches Debian packages, both
  OpenSSL tarballs, SoftHSM sources, and the Oracle client. With no network at all, neither
  path works and you need a previously built image.

### Database

- `npm run migration:new` — create new migration (interactive prompt)
- `npm run migration:latest-dev` — run pending migrations (dev, uses `src/db/knexfile.ts`)
- `npm run migration:rollback-dev` — rollback last migration batch (dev)
- `npm run generate:schema` — regenerate Zod types from DB into `src/db/schemas/` (always run after migration changes)
- `npm run seed-dev` — run database seeds

- **Every foreign-key column must be covered by an index** (its own, or as the leftmost column of a composite index). Postgres does **not** auto-index FK columns. This holds regardless of cascade behavior: an unindexed FK forces a seq-scan of the child table on every parent `DELETE`/`UPDATE` (per-row RI trigger), and the FK column is almost always also a join/filter key. Watch helper-generated FKs — `createJunctionTable` (`src/db/utils.ts`) creates CASCADE FK columns with **no index** on either side.
- **A read, update or delete on a partitioned table opens every partition unless it filters its partition key with a value known when the query is planned.** A bound taken from a column, a subquery or `now()` does not count, and neither does a lookup by `id` alone. Each connection then caches the metadata of every partition and its indexes (about 90 KB per partition of `certificate_requests`). For `certificate_requests`, go through `certificate-request-dal.ts`: new request ids are UUID v7 taken from `createdAt` (a `CHECK` refuses a mismatch), so by-id lookups add the `[createdAt, +1 ms)` window for them. Never add an upper `createdAt` bound to a check that must see every row (a guard before a connection or CA change, a poller), since a request written by a pod whose clock runs ahead would be missed. `CertificateRequestPartitionMaintenance` creates monthly UTC partitions up to 3 months ahead; never create partitions years ahead.

### Scaffolding

- `npm run generate:component` — interactive generator that can create a service module (DAL + service + types), a standalone DAL, or a router

Path alias: `@app/*` maps to `./src/*`.

## Linting, Formatting & Import Ordering

Oxlint (`.oxlintrc.json`) lints; its type-aware rules run through `oxlint-tsgolint` on TypeScript 7.
Existing `eslint-disable` comments, including `@typescript-eslint/` rule names, are honoured by Oxlint.
`import/no-cycle` is off: the backend has thousands of cycles through `@app/*` that ESLint's resolver never saw.
Type-aware linting is the `--type-aware` CLI flag, not `options.typeAware`: Oxlint rejects that option in a nested
config, which is what `backend/.oxlintrc.json` is to an editor opened at the repo root.
Editor setup for the Oxc extension lives in `backend/.vscode/` and `backend/.zed/`.

Oxfmt (`.oxfmtrc.json`) formats `src/**/*.ts` and sorts imports in this group order:

1. Side-effect imports
2. `node:` builtins
3. Third-party packages
4. `@app/` imports
5. Other absolute imports (`e2e-test/`)
6. Relative imports

Since TypeScript 5.7, `Buffer` is typed as possibly `SharedArrayBuffer`-backed, which WebCrypto, `@peculiar/x509`,
asn1 and pkijs reject. Declare `Buffer<ArrayBuffer>` (not the deprecated `NonSharedBuffer` alias) where a function really
returns one (for example `Buffer.concat`, `Buffer.from`, cipher output), and use `asNonSharedBuffer` from `@app/lib/fn` at a call
site that receives a plain `Buffer`.

## Architecture

### Domain Modules (new structure)

New backend code goes in domain modules under `src/domains/` (one folder per capability, `ce/` and `ee/` editions, class-based `module.ts`). Read [`src/domains/AGENTS.md`](src/domains/AGENTS.md) before touching one, and follow its "Migrating a legacy module" checklist when moving a service there. Read `src/domains/platform/ai/AGENTS.md` before changing the org AI model, the AI judge or structured output calls. Read `src/domains/platform/billing/AGENTS.md` before changing billing routes or services, and `src/domains/platform/in-app-notifications/AGENTS.md` before changing the in-app inbox. The sections below cover the older `src/services/` layout, which sticks around until each service moves.

### Service Factory + Manual DI

No IoC container. Every service is a factory function that receives explicit dependencies as a typed object and returns an object of methods. Dependencies are narrowed with TypeScript `Pick` to define minimal interface contracts.

The domains and the cron job are built in `main()` (`src/server/app.ts`) before the routes plugin, with `domains.license.start()` and `domains.kmsCore.start(cronJob)` right after the awaited `createDomains` (legacy services depend on domains, never the reverse, and queue workers read the license as soon as a factory starts them), and passed to `registerRoutes`, so plugins registered beside it (serve-ui) can use them too. The rest of the dependency graph is manually wired in `src/server/routes/index.ts` (5k+ lines, so search by name), in this order: DAL instantiation (each DAL factory receives the `db` client), service instantiation (each factory receives its DALs + other services), `server.decorate("services", {...})` exposing them as `server.services.*`, then route registration, where `registerV<N>EERoutes` is registered before `registerV<N>Routes` for each API version.

See `secretServiceFactory` in `src/services/secret/secret-service.ts` for a representative factory with ~20 dependencies. See `src/services/user/user-deletion-service.ts` for a simpler example (~10 dependencies).

### DAL Layer (Data Access)

Each service has a `*-dal.ts` that wraps `ormify()` (defined in `src/lib/knex/index.ts`). `ormify()` provides typed CRUD methods: `findById`, `find`, `findOne`, `create`, `insertMany`, `batchInsert`, `upsert`, `updateById`, `update`, `deleteById`, `delete`, `countDocuments`, `transaction`.

DALs extend these with custom queries — typically complex joins using Knex query builder and `sqlNestRelationships()` for nested entity mapping. All methods accept an optional `tx` parameter for transaction threading.

**Read replica pattern**: Read methods use `db.replicaNode()` (e.g., `(tx || db.replicaNode())(tableName)`), while writes always hit the primary (`(tx || db)(tableName)`). See any `ormify()` method in `src/lib/knex/index.ts` for the pattern.

`updateById` and `update` support atomic `$incr` and `$decr` operators alongside regular field updates.

**A dropped column does not fail type checking if the insert is built in a `.map()`.** TypeScript's
excess-property check only fires on a fresh object literal at the assignment site, so a stale field
survives when the literal is returned from a callback:

```ts
insertMany(names.map((name) => ({ name, role: "member", orgId }))); // compiles, then 500s at runtime
insertMany([{ name, role: "member", orgId }]); // TS2353
```

See `src/services/secret/secret-dal.ts` for a DAL that overrides the base `update` to auto-increment version and adds complex join queries.

### Service Module Structure

Services live in `src/services/` (100+ modules). Each typically contains:

- `*-dal.ts` — data access via `ormify()` + custom queries
- `*-service.ts` — business logic factory
- `*-types.ts` — DTOs and type definitions
- `*-queue.ts` — BullMQ async job handlers and/or cron-manager registrations (when needed)
- `*-fns.ts` — pure utility functions (when needed)

### Route Handler Pattern

Routes use Fastify's Zod type provider — schemas auto-generate OpenAPI docs. Each route specifies: `method`, `url`, `config.rateLimit` (using `readLimit` or `writeLimit` presets), `schema` (Zod schemas with `operationId` for OpenAPI), `onRequest: verifyAuth([AuthMode.*])`, and a `handler` that accesses business logic via `server.services.*`.

See `src/server/routes/v4/secret-router.ts` for a representative router file.

A route limiter for authenticated callers keys on `actorOrIpKey("<bucket>")` from `server/config/rateLimiter.ts` with `hook: "preValidation"`, never on `req.realIp`: the max is the caller's org plan, callers share NAT and sandbox addresses, and an IP can be rotated or forged. `actorOrIpKey` only uses the actor once `verifyAuth` accepted it (`req.isAuthVerified`), so put `verifyAuth` in the route's `onRequest`, never `preHandler`, which runs after the limiter and leaves the route counted per IP. Key on IP only for routes with no authenticated caller (sign-in, public share links, OCSP, JWKS, inbound callbacks). No limiter runs before auth: a route's `config.rateLimit` replaces the global 600-per-IP limiter rather than adding to it, and every limiter runs after the auth plugins' `onRequest` hooks, so floods of bad tokens are only limited in front of Infisical. Every request `verifyAuth` accepted also counts against its root organization's ceiling, except routes with `skipOrgBlocklistCheck` (`orgRateLimit`, applied in `server/plugins/inject-rate-limits.ts`; `rateLimits.orgLimit` from the license key `org_rate_limit`); a plan without that key has no ceiling. Rate limiting runs only when `isRateLimitEnabled` (`RATE_LIMIT_ENABLED`; unset means Infisical Cloud in production, so self-hosted and dedicated instances can opt in), so code that needs the rate limiter checks `server.hasDecorator("createRateLimit")`, and code that means "multi-tenant Infisical Cloud" (per-org shares and budgets) checks `isProductionMode && isCloud`, never the limiter.

A machine identity login route whose body names an `identityId` takes `config.rateLimit: identityLoginLimit` and `preHandler: (req, reply) => server.identityLoginRateLimit(req, reply, req.body.identityId)`, not `writeLimit`. A login has no token, so `writeLimit` would give it the 200 per minute default whatever the organization's plan; the preHandler looks up the identity's root organization and applies its plan's write limit, counted per root organization and IP so sub-organizations share it, and the per-IP `identityLoginLimit` runs first to cap those lookups. Keep LDAP auth on `writeLimit`: it checks passwords, so a plan must not raise how fast it can be tried.

Register a new route group in `registerApiRoutes` (`src/server/routes/api-routes.ts`), not inline in `registerRoutes`: `npm run generate:openapi-spec` builds the spec, and from it the blackbox client, by registering those routes on a bare server with no database, Redis or services. For the same reason, read `server.services` only inside handlers. A router that needs a service while registering fails that script by name until it gets a stub in `scripts/generate-openapi-spec.ts`.

`npm run build` runs that script with `--public` and writes the spec a production server serves to `dist/openapi`, so a route missing from `registerApiRoutes` is missing from the published docs, and a router that fails the script fails every image build. A production server reads `/api/docs/json`, `/api/docs/yaml` and `?tag=` from those files (`prebuiltSpecFile` in `src/server/plugins/swagger.ts`) and never calls `fastify.swagger()` for a request: building the YAML is synchronous and blocked a production event loop for 17 seconds. Keep it that way when changing the docs routes; a new response variant needs a file from the script, not a build on request. A server run from source has no files and builds the spec in memory.

### Auth System

Auth extraction happens in `src/server/plugins/auth/`:

- `inject-identity.ts` — detects auth mode from request headers and attaches identity to request
- `verify-auth.ts` — middleware that checks if the request's auth mode is in the route's allowed strategies
- `inject-actor-context.ts`: builds `req.actor`: the actor context (`TActorContext`: principal and org) from `actorContextService.forRequest`, plus the flat `type`/`id`/`orgId`/`authMethod` fields existing services still read. New code passes `actor: req.actor` and reads `principal` / `org`. It refuses with 401 a session the org's SSO policy no longer allows. Keep it to that: it may refuse a request on facts about the session and its org, never on what the actor may do, and it does no read a single permission service needs (see `src/domains/platform/organizations/AGENTS.md` for how the org is read once).
- `inject-assume-privilege.ts` — privilege escalation support
- `superAdmin.ts` — super admin flag injection

**Auth modes** (defined in `AuthMode` enum):

- **JWT** — user browser sessions (decoded from `Authorization: Bearer` header)
- **IDENTITY_ACCESS_TOKEN** — machine-to-machine identity tokens
  A TLS Certificate Auth token may carry an RFC 8705 `cnf` (`x5t#S256`) claim. `AccessTokenService.validate` and `renew` then reject it unless the proxy-forwarded client certificate matches (`AccessTokenClaims.assertCertificateBinding`).
- **SCIM_TOKEN** — SCIM provisioning tokens
- **OAUTH**: delegated user tokens the OAuth Server domain issues. Same JWT shape and session binding as
  `JWT`, told apart by an `oauthClientId` claim. See [Delegated OAuth tokens](#delegated-oauth-tokens).

**Deprecated auth modes (do not use in new code):**

- **API_KEY** — user API keys (from `x-api-key` header). Deprecated — use identity access tokens instead.
- **SERVICE_TOKEN** — service tokens (Bearer tokens starting with `st.` prefix). Deprecated — use identity access tokens instead.

If you encounter `API_KEY` or `SERVICE_TOKEN` in existing code, do not replicate them in new routes or services. All new machine authentication should use `IDENTITY_ACCESS_TOKEN`.

Token detection logic in `inject-identity.ts` checks `x-api-key` header first, then parses `Authorization: Bearer` and inspects JWT `authTokenType` field to determine mode.

#### SSO session binding

A session minted by a SAML, OIDC or LDAP login carries `issuingRootOrgId`, the root org whose IdP
issued it (User Accounts' `sessionIssuanceService.issueProviderSession` sets it; own-credential sessions never have it). An org that
enforces SSO admits only sessions its own IdP issued. Enforcement is a property of the session, not a
permission: `inject-actor-context.ts` asks the Organizations domain once per request
(`actorContextService.forRequest`, which reads the org and its root's `authEnforced`,
`googleSsoAuthEnforced` and `bypassOrgAuthEnabled`, then `SsoPolicy.refusalFor` the session's auth method
and `issuingRootOrgId`), and answers a refused session with 401 (`OrgSsoRequired` or `ForeignSsoSession`),
which the frontend treats as signed out. That covers a session that was already open when enforcement was
turned on, and a change applies on the next request. Members who can bypass SSO are let through (the bypass is
read only when the policy refuses, from the user's root org roles), and a token with no claim (issued before it
existed) is taken at its auth method. A sub-org has no enforcement of its own and follows its root, and only a
root org role can bypass it, so a sub-org admin role exempts no one. Flows that act on an org other than the
request's (`selectOrganization`, OAuth consent, token exchange) call `ssoSessionService.findSsoSessionRefusal`
for that org themselves. Never check SSO inside a permission service.

**Every path that issues or re-issues a user token must carry the claim forward** (MFA, refresh,
signup, org deletion, delegated OAuth codes and tokens). A dropped claim reads as a pre-claim token
and passes every org's enforcement. `selectOrganization` audits the refusal
(`SELECT_ORGANIZATION_REFUSED`) when `findSsoSessionRefusal` returns `FOREIGN_SSO_SESSION_ERROR_NAME`.

#### MFA for SSO logins

**Before changing `ssoMfaTrust`, `IdpMfaSignal`, the SSO callbacks' MFA handling or `MfaPolicy.trustsIdp`,
read [`src/services/auth/AGENTS.md`](src/services/auth/AGENTS.md).** For code elsewhere: `MfaPolicy.trustsIdp`
(User Accounts) is the only reader of the setting, and an IdP's MFA verdict never sets `isMfaVerified`, which
still means "proved a factor to Infisical" (step-up and PAM MFA rely on it).

#### One active SSO method per organization

An organization has one active SSO method at a time (SAML, OIDC or LDAP); inactive configs of the other
methods may exist beside it. `SsoConfigGuards.assertCanActivate` (User Federation EE,
`services/helpers/sso-config-guards.ts`, over `SsoMethodSelection`) returns a 409 while another method's config
is active, and every path that can turn a config on calls it: a create with `isActive: true`, and an update that
changes `isActive` from false to true (not one that resends true, so a Terraform apply on an active config never
fails). A new SSO method must call it from both and be added to `SsoMethodSelection`, or API and Terraform clients
can leave an org with two active.

`orgAuthMethod` (User Federation's `ssoMethodService.findOrgAuthMethods`, not a column) names that active method:
`saml`, `oidc`, `ldap`, or empty. Check SCIM preconditions against `saml` and `oidc` explicitly (as
`ScimUserService.createUser` does), never with a truthiness test, because SCIM provisions SAML and OIDC aliases only and an LDAP org would otherwise pass.

#### Delegated OAuth tokens

Two grants issue them: the authorization code flow (consented `scopes`) and the RFC 8693 token exchange
(`delegation: "full"`, no scopes).

**Opting a route in.** `verify-auth.ts` rejects `AuthMode.OAUTH` on any route that doesn't list it; most
product `AuthMode.JWT` routes do. Two things have to hold before adding it. The route must not be an
administration route (below). And the handler must actually **check** a CASL ability, because that check
is where the granted scopes get intersected in: building an ability and throwing it away
(`getOrgPermission` used as a membership gate) narrows nothing. `hasRole(...)` returns false for a
scope-narrowed token, so a route that authorizes on a role alone denies every such token; it does not
narrow a fully-delegated one. Rough proxy: nothing passing `requireOrg: false` accepts `AuthMode.OAUTH`.

**Administration is read-only for a delegated token.** A delegated token can look at anything the
authorizing user can, but it changes nothing under **Administration**: no create, update, or delete, at
either level. The frontend nav is the boundary, and it is worth opening (`OrgNav.tsx`,
`OrgSubmenuView.tsx`, `SecretManagerNav.tsx`, `submenus.tsx`) when a new route's side is unclear. The
surfaces it covers:

- **org access control** — members, groups, identities (including memberships, templates, and all
  thirteen `identity-*-auth-router.ts`), org roles, invites, external group-to-role mapping
- **usage & billing**: `domains/platform/billing/ee/router/` (`billing-router.ts`, `org-plan-router.ts`)
- **audit logs** — the org and project log reads plus audit log streams
- **org settings** — org update and incident contacts, SSO and provisioning (SAML, OIDC, LDAP, SCIM,
  GitHub org sync, email domains), networking (gateways, gateway pools, relays), encryption (external
  KMS, KMIP, KMIP servers, HSM connectors), project templates, sub-orgs, workflow integrations
  (Slack, Microsoft Teams), and the org-wide EnvKey/Vault migrations on the settings tab
- **project access control** — memberships for users, groups and identities, project roles, additional
  privileges, folder grants, project keys, service tokens, and the per-resource equivalents under PAM,
  cert manager, code signing and PKI applications
- **project settings** — project update and delete, environments, tags, approval policies, webhooks,
  trusted IPs, secret validation rules, project KMS, blind index, audit log retention, E2EE upgrade,
  and the secret scanning `configs` routes

In practice that means `GET` keeps `AuthMode.OAUTH` and `POST` / `PATCH` / `PUT` / `DELETE` lose it. The
method is the test because `CODE_QUALITY.md` already requires `GET` to be safe, so it needs no per-route
judgment. Two adjustments to that rule, both small enough to enumerate:

- **A `POST` that only reads keeps it.** Nine endpoints are `POST` solely because a lookup needs a request
  body: `POST /v1/identities/search`, `POST /v2/identities/search`, `POST /v2/identities/search/count`,
  the two `memberships/details` routes, and the dashboard's `secrets-overview`, `secrets-details`,
  `secrets-deep-search` and `secrets-by-metadata`, which carry search terms users paste secret values
  into and so keep them out of URLs. All nine check a CASL read ability.
- **A read that hands back credential material loses it**, because the point of closing administration is
  that a third-party application should not end up holding the org's secrets. Five routes:
  `GET /v1/sso/oidc/config` (`clientSecret`), `GET /v1/ldap/config` (`bindPass`),
  `GET /v1/workspace/:projectId/kms/backup` (the project's KMS backup blob), and Slack
  `GET /install` / `GET /reinstall`, which gate on `OrgPermissionActions.Create` and exist only to start
  an install. Everything else reads through a sanitized schema — `sanitizedClientSecretSchema` returns a
  prefix, `sanitizedExternalSchemaForGetById` drops provider credentials, `ScimTokensSchema` carries no
  token. Check the response schema, not the route name, before opening a new administration read.

Three things are first-party outright, because they sit outside an org and the nav boundary doesn't
reach them:

- account self-management (user, password, MFA, sessions, login, signup, notifications, announcements)
- super-admin routes (`v1/admin-router.ts`), where `verifySuperAdmin` reads
  `user.superAdmin` rather than an ability
- `POST /v2/organizations`, and the org reads that return more than the token's org: `GET /v1/organization`,
  `GET /v1/organization/accessible-with-sub-orgs`, `GET /v1/organization/:organizationId`. All pass
  `requireOrg: false`, so nothing narrows them

Everything else that used to be listed here individually — OAuth client CRUD, assume-privilege, deleting
an org or sub-org, minting SCIM tokens, KMIP client certificates or gateway / relay / KMIP-server
enrollment tokens, registering identity auth methods — is an administration write, and closed by the rule
above rather than by its own exception. Two of those reasons still generalize, so keep them in mind when a
**product** route does the same thing:

- **A route that leaves behind something able to authenticate later can't accept a delegated token.**
  Revocation reaches only the sessions tagged with the client's `sessionUserAgent`, so a credential or an
  auth method bound to a key the caller holds survives deleting the application and rotating its secret,
  and authenticates as a principal no OAuth scope intersects. Whether the route hands secret material back
  is beside the point, so start any new route that writes a trust anchor (bound issuer, signing key, CA,
  cloud principal) first-party.
- **Nor can a route that reissues the caller's session.** `DELETE /v2/organizations/:organizationId`
  returns a fresh pair from User Accounts' `sessionIssuanceService.issueUserTokens`, which takes no delegation parameter, so a
  delegated caller would exit with a first-party session.

**Delegation markers.** A token carries `scopes` or `delegation: "full"`, never both
(`TDelegatedTokenClaims`, signed only by User Accounts' `sessionService.issueDelegatedTokens`). The org and project permissions intersect the user's rules with `scopes`
(`OrgPermission.fromGrants`, `ProjectPermission.build`, through `RuleSet.narrowTo`), and a delegated
token holds no roles (`hasRole` is false). `inject-identity.ts` sets
`RequestContextKey.OauthScopes` for every scope-narrowed token (even `[]`, which denies everything) and
leaves it unset only for full delegation. Matching full delegation **positively** is what makes a dropped
claim fail closed instead of promoting the token.

**The OAuth provider itself** (clients, consent, the grants, the token endpoint's RFC 6749 error body, the
subject token exchange) is the OAuth Server domain: read
[`src/domains/platform/oauth-server/AGENTS.md`](src/domains/platform/oauth-server/AGENTS.md) before changing how a
delegated token is issued, refreshed or revoked.

**Public clients and the MCP endpoint.** A public client (a `client_id` that is an https metadata document URL,
such as Claude) can only be granted the MCP endpoint, and the token carries the address the client asked for as `aud`.
Check a `resource` or `aud` with `oauthAuthorizationService.isMcpResource` and name the address with
`oauthAuthorizationService.getServerUrls().mcpResource`, never by comparing to `SITE_URL`: with `MCP_SERVER_URL` set
the endpoint has two addresses. MCP-only scopes (`OauthScopeRequest`) are only
granted with that resource, so OAuth applications using the REST API still only get `secrets:read`. `inject-identity.ts` rejects a token with `aud` everywhere but `MCP_ENDPOINT_PATH`, and
the MCP route rejects OAuth tokens without it; keep both, or an MCP client becomes a delegated client of the whole API. The MCP route accepts user logins only (`AuthMode.OAUTH`), so a tool may
only do what a route accepting `AuthMode.OAUTH` does. Two sets of tools are exceptions. The environment tools: Full Access names
environment changes on the consent screen and `secrets-management.delete-environment` only soft deletes, but the environment routes stay
closed to `AuthMode.OAUTH`, because a token-exchange token carries no scopes and must not change project settings
(Administration above). The Certificate Manager tools that request and renew certificates or read a private key: Full Access
names those on the consent screen, but their routes in `certificate-router.ts` stay closed to `AuthMode.OAUTH`, because a
certificate or key keeps authenticating after the OAuth application is revoked (see the delegated-token rule above). The tools call services directly, so each does what its REST
route does (audit log with `UserAgentType.REMOTE_MCP`, secret read activity, the same PostHog event). Each product's tools
live in `server/routes/mcp/tools/<product>.ts` and are registered in `PRODUCT_TOOLS` (`mcp-server.ts`) with that
product's scopes, so a connection only lists the tools of products it was granted; register through the context's
`registerTool`, which applies the scope check, the organization's MCP access switch (`mcpEnabled`, checked by
`oauthAuthorizationService.assertOrgMcpAccess` because turning it off keeps existing connections) and the denial audit
every tool needs. A PR that adds or changes a route of a product with tools decides in the same PR whether a tool is added or changed to
match, because the tools call the services directly and nothing else keeps the two in step; for each such route it
leaves without a tool change, the PR description says why.

**Resources products serve.** A product can serve its own OAuth resource (Agent Vault's MCP gateways) through the OAuth
Server's `oauthResourceService`, registering a provider from `server/routes/index.ts` once its services are built. Its
tokens carry the `oauthResourceKind` claim, which `inject-identity.ts` refuses everywhere, so
`oauthResourceService.verifyResourceAccessToken` is the only way to accept one. See the OAuth Server's `AGENTS.md`
("Resources products serve") and `src/ee/services/agent-vault/AGENTS.md` ("MCP gateways").

**Recording connections.** Every MCP grant records its organization, client, scopes and resource in
`oauth_authorizations`, which the org's MCP connections list and revoke read; the OAuth Server owns the table and its
rules (see its `AGENTS.md`).

### User Aliases: Provisioning Identifiers and IdP Profile Sync

**Before touching SCIM user handlers, SAML, OIDC, LDAP or social login, or any invite / removal path that
resolves people by identifier, read [`src/services/user-alias/AGENTS.md`](src/services/user-alias/AGENTS.md)
and the federated account port in
[`src/domains/platform/user-accounts/AGENTS.md`](src/domains/platform/user-accounts/AGENTS.md).** The SAML, OIDC,
LDAP and social sign-in services, the GitHub team sync and their routers are User Federation's; read
[`src/domains/platform/user-federation/AGENTS.md`](src/domains/platform/user-federation/AGENTS.md) before changing one.
In short: resolve by exact `users.username` first and only then by
`federatedAccountService.queryOrgMemberAccounts`; match `externalId` exactly (never case-folded), scoped by org
and alias type; treat ambiguity as an error. Sign-ins provision accounts only through that port.

### Permission System (CASL)

Uses CASL (`@casl/ability`) with MongoDB-style rules, behind the domains' permission services. Each scope owner
builds its own permission; read `src/domains/platform/access-control/AGENTS.md` before changing how one is built.

- Access Control (`domains/platform/access-control`): who holds what (`actorGrantsService.getActorGrants`), the
  `Permission` base (`can`, `assert`), `RuleSet` (rule order) and `Grant`.
- Organizations: `orgPermissionService.getOrgPermission({ actor })`; org actions and subjects in
  `domains/platform/organizations/ce/models/permissions/org-permission-set.ts`.
- Org Management (`domains/platform/org-management`): org roles, incident contacts, groups and sub-orgs, the admin
  plane above Organizations. Read `src/domains/platform/org-management/AGENTS.md` before changing any of them.
- Projects: `projectPermissionService.getProjectPermission({ actor, projectId, type? })` and
  `projectResourcePermissionService`; project actions and subjects in
  `domains/platform/projects/ce/models/permissions/project-permission-set.ts`. Read
  `src/domains/platform/projects/AGENTS.md` before changing what a project permission or a project role is.
- Project Management (`domains/platform/project-management`): creating, deleting and restoring projects, project
  memberships, roles, additional privileges and templates. Read `src/domains/platform/project-management/AGENTS.md`
  before changing any of them; legacy services (`membership-user`, `membership-group`, `membership-identity`,
  `project-service.ts`) call it for those writes rather than writing the rows themselves.
- Products: `secretsPermissionService.getSecretsPermission` (every Secret Manager check),
  `pamPermissionService`, `accessBundlePermissionService`, `applicationPermissionService`,
  `signerPermissionService`, `kmsPermissionService`. A product whose roles mean something else passes Projects a
  `TProjectRoles` (PAM, Agent Vault, KMS); resource roles are a product's `TResourceRoles`.
- Services take `actor: TActorContext` (`req.actor` in a router) and check with
  `permission.assert({ action, subject, fields })`.

**Project permission actions** include standard CRUD plus specialized ones like `DescribeSecret` (see metadata without value), `ReadValue`, `GrantPrivileges`, `AssumePrivileges`, `Lease` (for dynamic secrets). See `ProjectPermissionActions`, `ProjectPermissionSecretActions`, `ProjectPermissionDynamicSecretActions`, and `ProjectPermissionIdentityActions` enums in `project-permission-set.ts`.

Built-in roles: `Admin`, `Member`, `Viewer`, `NoAccess`. For PAM and Agent Vault `getPredefinedProjectRoles` (Project Management's `ce/module`) returns only `Admin` and `Member`, because their project roles (`PamProjectRoles`, `AgentVaultProjectRoles`) resolve every other slug to the member set; Project Management's `ProjectRoleService` lists built-in roles through that one function, so every role picker follows. Custom roles use unpacked CASL rules stored in the database. Rules can include conditions with operators `$IN`, `$EQ`, `$NEQ`, `$GLOB` (for pattern matching like `prod-*`). See `PermissionConditionSchema` in `src/lib/casl/permission-schemas.ts`.

**Build every ability with `conditionsMatcher` from `@app/lib/casl`, and compare secret paths with `canonicalizeSecretPath` (`lib/fn/string.ts`).** Folder lookups skip empty segments, so `prod`, `//prod` and `/prod/` all resolve to the `/prod` folder; the matcher canonicalizes a subject's `secretPath` so rules see that folder, and `resolvePolicyForPath` does the same for change policies. An ability built with another matcher, or a path check outside CASL that compares raw strings, evaluates rules against a different path than the folder the request acts on.

**Privilege boundaries mean different things on the two privilege systems.** `organizations.shouldUseNewPrivilegeSystem` (default `true`, backfilled `false` for orgs predating March 2025) picks which. `permission.assertBounds({ actions, subject, fields, targets, message })` (Access Control's `ActorPermission`, which the org or project permission service builds with the actor's org flag; `boundsViolations` returns the same answer without throwing) is the shim. It throws `PermissionDeniedError` named `PermissionBoundaryError`, which the HTTP layer answers as `PermissionBoundaryError`, so match it by name (`PERMISSION_BOUNDARY_ERROR_NAME`), not by class. On the new system it collapses to `permission.can({ action, subject, fields })` for any of the actions, on the legacy one it runs `validatePermissionBoundary`, requiring the actor to out-rank every role the target holds. So a boundary at a call site that already gated on the same action is a no-op for new-system orgs and the only protection for legacy ones. Two consequences: "the route checks the action" is not a substitute for a boundary, and adding one is not a behavior change for most tenants. Prefer `getOrgPermissionByRoles` / `getProjectPermissionByRoles` with one target per role over fetching the target's merged permission, and check them with `permission.assertOutranks({ held })` (the roles the member holds now, from `membership.boundedRoleSlugs()` or `Membership.boundedSlugsOf(rows)`; holding none still needs the change permission) and `permission.assertCanGrant({ roles })` (each role being given; giving none checks nothing). Both pass each role's slug as `assignableRole`, so don't map role permissions to `targets` by hand. It bounds each role separately, and it avoids `getProjectPermission`, which (through `recordProjectAccess` in `server/lib/project-audit-context.ts`) stamps whichever actor it was called for onto the request context the audit log reads.

**Identity auth-method access goes through `assertIdentityAuthAccessAllowed`** (`domains/platform/machine-identities/ce/services/helpers/identity-auth-permission.ts`), because repointing an identity's auth trust lets the caller authenticate as that identity. It's both the gate and the boundary: it checks the identity action itself on both privilege systems, and on legacy also makes the actor out-rank every grant the target holds. The boundary alone isn't enough, since it passes for any target you cover, and for an org identity it only sees org-scope grants, so a no-access org identity that's admin in projects would be open to anyone. Callers don't repeat the action check. The 13 auth services and the template update call it once per attach/update/revoke, outside the `identity.projectId` branch so both scopes are covered, and a new auth method should too. Only the fine-grained action gates these paths, at both scopes; the old coarse org checks (`edit`, `create`, `read`, `delete`) are gone. Credential issuance (`createTokenAuthToken`, `createUniversalAuthClientSecret`) goes through it under `create-token`, since minting a credential is the same escalation as repointing the trust, and so do the per-credential paths: `updateTokenAuthToken` under `create-token`, `getUniversalAuthClientSecrets` / `getUniversalAuthClientSecretById` under `get-token`, and `revokeUniversalAuthClientSecret` under `delete-token`. **`PROJECT_ACTION_BY_ORG_ACTION` must map each org action to its project equivalent**, since project identities get checked against the mapped one. `revokeTokenAuthToken` and `clearUniversalAuthLockouts` are still unbounded in both scopes (and the former gates on `edit` where its UA counterpart gates on `delete-token`); that predates the helper and is a deliberate gap, not an oversight to copy. The target's grants come from the domains' `getGrantPermissions` (`orgPermissionService`, or `projectPermissionService` plus `secretsPermissionService.getFolderGrantPermissions` for a project identity), not from a membership lookup, and they return one permission per distinct role and per privilege rather than per membership. Two things a role-slug resolver misses: a group-derived membership carries a NULL `actorIdentityId`, so `membershipIdentityDAL.getIdentityById` never sees it, and an additional privilege carries a raw permission blob with no slug at all, so no `*PermissionByRoles` path can express it. Either omission clears an actor that out-ranks the target's direct roles but not its effective access. They read the same `actorGrantsService.getActorGrants` the permission itself is built from, so the bounded set cannot drift from the effective one.

**A disabled machine identity (`identities.isDisabled`) can't log in, and its existing tokens are refused until it is enabled.** `identityLoginService.login` (`domains/platform/machine-identities/ce/services/identity-login/service.ts`) calls `identity.assertNotDisabled()` after the method's `verify` and before `onAuthorized`, so every auth method that logs in through it is covered and a refused login records no use and no last login; a path that issues a token without `login` must check `identity.isDisabled` itself, as Token Auth's `createToken` does with its own 400. Existing tokens are denied in `AccessTokenService.assertNotRevoked` with `RevocationDenyReason.IdentityDisabled`, found through a scoped revocation marker (`IDENTITY_DISABLED_SCOPE`) in the marker read the check already makes, so the token check never loads the identity; don't add an `identities` read there. That reason is reversible (`RevocationMarker.isReversibleReason`), so its cached verdict is version-stamped, and enabling the identity deletes the marker and makes its old tokens work again. Any path that changes `isDisabled` goes through `IdentityLifecycle.setDisabled`, which saves the flag and writes or removes the marker in one transaction and bumps the revocation version after it commits; a flag saved any other way leaves the tokens working, or refused, against what the identity shows. Disabling is its own endpoint (`PATCH .../identities/:identityId/status`, `setOrgIdentityDisabled` and `setProjectIdentityDisabled`), not a field on the identity update. An Agent Vault session is not an access token, so `$authorizeSessionOwner` (`ee/services/agent-vault-proxy/agent-vault-proxy-service.ts`) reads the flag itself; give any other credential a machine identity can hold its own check. Only the organization or project that owns the identity may change it. The out-rank check on that change (`assertOutranks` with `Edit` in `setOrgIdentityDisabled` and `setProjectIdentityDisabled`) binds only on the legacy privilege system: it passes `Edit`, which the service already asserted, so on the new system anyone with identity `Edit` can disable or enable any identity in scope. Don't rely on it to stop a weaker actor from re-enabling an identity an admin disabled.

**Auth template propagation is serialized with row locks on `identity_auth_templates`.** A template edit rewrites every linked identity's auth, and a link copies the template's values onto the identity row, so the two must not interleave: a link landing between the edit's permission loop and its writes would be rewritten by an actor never checked against it, and an edit landing between a link's validation and its insert would leave the identity holding values the template no longer has. `AuthTemplateService.updateTemplate` and `deleteTemplate` (`machine-identities/ee/services/auth-templates/service.ts`) take the row `FOR UPDATE` as the first statement of their transaction, and the edit re-reads usages through `tx` under that lock and returns a 409 if an identity appeared since the checked set was built; its propagation writes are also scoped to the checked ids so the privilege invariant does not rest on the lock. Every path that copies template values onto an identity (the three attaches, and the three identity updates when they load a template) calls `AuthTemplateLinks.assertUnchangedForLink` (`domains/platform/machine-identities/ce/services/auth-template-links/service.ts`) as the first statement of its transaction: a `FOR SHARE` read plus an `updatedAt` comparison against the row it validated outside the transaction, 409 on mismatch. Lock order is template row first, identity row second; unlink and non-linking identity updates take no template lock and never wait on it, so no cycle is possible. Nothing slow may sit under either lock, which is why LDAP attach runs `ldapClient.testConnection` before its transaction opens. A new path that copies template values onto an identity must call the helper inside its transaction.

**Deny an RBAC check with `permission.assert(...)`, never with `ForbiddenRequestError`.** `audit-log-permission-denied.ts` records a permission-denied audit event for every refused check a request throws (the domains' `PermissionDeniedError` with a denial, CASL `ForbiddenError`, `PermissionBoundaryError`), and skips plain `ForbiddenRequestError` and a `PermissionDeniedError` with no denial, because those are auth-mode, plan, membership and ownership refusals. A service that calls `permission.can()` and throws `ForbiddenRequestError` itself therefore produces no denial event, and nothing fails to tell you. When the check has a fallback (a second action, an approver, an application grant), test the fallbacks first and make `permission.assert(...)` the last check, so the denial is recorded with a real action and subject. Keep `ForbiddenRequestError` for refusals that are not about a permission.

**Project permission caching**: each owner caches its own data with the fingerprint-based two-tier cache
(`withCacheFingerprint` in `src/lib/cache/with-cache.ts`): a 10s marker serves cached data with 0 DB reads, a 10m
payload holds the data and its fingerprint, and on marker expiry a fingerprint read decides between reusing the
payload and a full re-read. Tests run with the marker off (`isTestMode`), so every read checks its fingerprint.

- `ActorGrantsCache` (Access Control): an actor's grants in one project, fingerprinted over its memberships (org,
  project and resource), role assignments, custom roles, project privileges and attributes. Membership and role
  changes need no invalidation call; they show within the marker TTL.
- `ProjectCache` (Projects): the project row, fingerprinted on its deletion state.
- `FolderGrantCache` (Secrets): the actor's folder grants, fingerprinted on the grants above plus the project's
  folder version counter, which writers must bump (see Folder RBAC below).
- Expired temporary roles and grants are dropped by the models on every read, whatever the cache holds.
- Org grants and resource memberships are read on every request (memoized per request only).

**Folder RBAC (folder-scoped privileges)**: `additional_privileges` rows with a `folderId` + `role` (`SecretFolderRole`, rules in `domains/secrets-manager/secrets/ce/models/permissions/folder-roles.ts`) are Secrets' folder grants, covered by a per-project folder version counter (`project-folder-permission-version:<projectId>`). A grant's path comes from the folder tree, so a rename changes what it allows without touching its row. Therefore:

- **Call `secretsPermissionService.within(sealKnexTransaction(tx)).invalidateFolderGrants({ projectIds })`** (or `invalidateFolderGrants` outside a transaction) from folder-access grant create/update/delete and from every folder rename, move or delete path.
- **Membership teardowns must not call it**: the membership row they delete is already in the grants fingerprint. This holds only while a teardown reaps grants in exactly the projects the actor is losing.
- A folder grant's rules are a deny of every secretPath-capable subject at the granted path followed by the folder role's allows (`FolderGrants.rules()`). Adding a secretPath-scoped subject or action fails the folder grant rule tests until you extend `FOLDER_SCOPED_DENY_RULES`.
- A grant on any folder may apply to subfolders (`appliesToSubfolders`, `isPermissionRecursive` on the folder access API); creating one, updating one that is or becomes recursive, or deleting one needs `ManageAccess` over the folder's whole subtree (`assertManageFolderSubtree` in `folder-permission-fns.ts`). `FolderGrants.rulesByGrant()` orders the recursive grants shallowest first, then the exact ones, so the deepest recursive grant above a folder decides it and an exact grant overrides every recursive grant at its own folder only. Each grant's denies go right before its own allows; never group every deny ahead of every allow, or a shallow grant's allows override a deeper recursive grant's denies. The recursive Edit, Manage and FullAccess tiers (`RECURSIVE_SECRET_FOLDER_ROLE_PERMISSIONS`) also allow `SecretFolders` Create and Edit across the subtree, and an exact grant keeps them only when the nearest recursive grant above it gives them. The folder access sheet's `inheritedFolderRBACAccess` (`pickInheritedGrants` in `folder-access-roles-fns.ts`) must pick the same grant that order lets decide.
- The folder access sheet roster is cached per `(projectId, folderId, actorType)` behind a per-project roster version (`ProjectFolderAccessRosterVersion`, read from the primary): every project-scope membership write bumps it after it commits with `invalidateFolderAccessCache` (`folder-permission-fns.ts`). Never go back to deleting keys by pattern, which scans the whole keyspace inside the request.

### Request-Scoped Memoization

A per-request in-memory cache that eliminates redundant DB reads within a single HTTP request. Defined in `src/lib/request-context/request-memoizer.ts`, attached to Fastify's `@fastify/request-context` as the `memoizer` field (initialized in `src/server/app.ts`). Cache is automatically garbage-collected when the request ends — zero staleness risk, zero infrastructure.

**How it works**: `RequestMemoizer` wraps a `Map<string, unknown>` with an async `getOrSet(key, fetcher)` method. Concurrent calls for the same key coalesce onto a single fetcher invocation (in-flight deduplication). The `requestMemoize(key, fetcher)` helper reads the memoizer from request context and falls back to direct execution when no context exists (e.g. queue workers).

**Currently memoized**:

- The project and org permission services memoize per actor context (`ActorContextMemo` in `domains/lib/actor-context`), which lives as long as the request: a batch of 50 secret checks loads the project and grants once.
- `projectDAL.findById`: in project-bot-fns.ts.

**Usage pattern**:

```ts
import { requestMemoize } from "@app/lib/request-context/request-memoizer";

// In a service or function called during request handling:
const project = await requestMemoize(`project:findById:${projectId}`, () =>
  projectDAL.findById(projectId),
);
```

**When to add more items to request-scoped memoization**:

- The data is **read-only within the request** — no mutations to the same record happen between reads.
- The same DAL call (same table, same ID) is made **2+ times in the same request** across different services or functions. Check with Datadog traces or by searching for the DAL method across call sites in the hot path.
- The call does **NOT use a DB transaction** (`trx` parameter). Transactional reads may see different data than read-replica results; memoizing them could return stale data.
- The call is on a **hot path** (auth, permissions, secret CRUD). Low-frequency admin endpoints don't benefit enough to justify the added indirection.

**When NOT to use**:

- Inside DB transactions — pass `trx` directly, skip memoization.
- For data mutated within the request and re-read (e.g. KMS key creation writes to the project row, then re-reads it).
- In queue workers or background jobs — the helper falls back gracefully, but there's no request lifecycle to scope the cache.
- For write operations — only memoize reads.

**Key format convention**: `<entity>:<method>:<id>` for DAL calls (e.g. `project:findById:${projectId}`), `permission:<scope>:<id>:...` for permission results.

### Queue System (BullMQ)

Queue infrastructure in `src/queue/queue-service.ts`. Defines 30+ named queues via `QueueName` enum (e.g., `SecretRotation`, `AuditLog`, `IntegrationSync`, `SecretReplication`, `SecretSync`, `DynamicSecretRevocation`). Each queue has typed payloads defined in `TQueueJobTypes`.

Queue jobs support: delays, attempts with exponential/fixed backoff, and completion/failure cleanup. **Use BullMQ only for event-driven, payload-carrying work** — jobs enqueued in response to a request or another job (audit log writes, integration syncs, secret replication, webhook fan-out, etc.).

**Do NOT use BullMQ repeatable jobs or `JobScheduler` for recurring/cron-pattern work.** All scheduled/periodic tasks must use the cron manager (see below). The previous BullMQ-repeatable pattern has been migrated off, and `queueServiceFactory` actively cleans up stale repeatable queues and schedulers on boot (`staleQueueNames` in `src/queue/queue-service.ts`) — re-introducing a BullMQ repeatable will collide with that cleanup and cause double execution.

Queue handler factories (e.g., `src/services/secret/secret-queue.ts`) follow the same DI pattern as services — they receive DALs and services as dependencies.

A secret sync holds its lock (`KeyStorePrefixes.SecretSyncLock`) for five minutes. A destination that waits out a rate limit must call `extendLockForWait` (`TSyncSecretDeps`) before each wait and stop if it rejects, or a long sync outlives the lock and another run of the same sync writes beside it (`src/services/secret-sync/buildkite/` is the reference).

`queueService.start(name, handler, opts)` accepts `concurrency` (per-worker parallelism ceiling) and BullMQ's `limiter: { max, duration }` (fleet-wide throughput cap, coordinated via Redis). Use both to **rate-shape DB-heavy background work** so a large backlog drains as an even plateau instead of a burst — see `src/services/project/project-cleanup-queue.ts`. The cron cadence must not be the pacer; load is bounded by `concurrency × per-job cost`, and the limiter caps steady throughput.

**`INFISICAL_RUN_MODES` gates the consumer, never the producer.** `start()` creates the BullMQ `Queue` for every queue in every run mode, and only skips creating the `Worker` when the queue isn't consumed by this pod: `secret-scanning` covers `SECRET_SCANNING_QUEUES`, `general-workers` covers everything else. This invariant is what makes splitting the fleet safe — an API-only pod runs no workers at all but must still be able to enqueue, since `queue()` silently no-ops on an uninitialized queue (`await q?.add(...)`) and would otherwise drop every job destined for another pod's worker. It also means `upsertJobScheduler` works from any pod, so boot-time scheduling needs no run-mode branch.

`QUEUE_WORKERS_ENABLED` and `QUEUE_WORKER_PROFILE` were replaced by `INFISICAL_RUN_MODES` and no longer exist.

**Worker heartbeats detect a fleet nobody deployed**, since an ungated producer means an `api`-only deployment silently queues work nothing consumes. In `src/lib/worker-heartbeat/worker-heartbeat.ts`: a `general-workers` pod `startReporting`s itself into a per-worker-type sorted set scored by its heartbeat deadline (60s beat, 5-minute TTL), and an `api` pod that doesn't run the fleet `startMonitoring`s it, logging an error while no instance reports. Observation only — never wire it into `/api/status`; a deployment missing its workers must still serve API traffic.

### Scheduled Jobs (Cron Manager)

Recurring work runs through the cron manager in `src/lib/cron/cron-job.ts` (`cronJobFactory`). A single instance is constructed in `src/server/routes/index.ts` and injected as `cronJob` into any service that needs to schedule periodic work. The factory exposes `register`, `start`, `stop`, and `runNow`; `start` is called once after construction, and `stop` is invoked during graceful shutdown to drain in-flight handlers. Routes reach it as `server.services.cronJob`.

**Only `general-workers` pods start the manager's timers**, so only they execute a scheduled handler; every pod still calls `register`. The separate `cronJobs` array in `src/server/routes/index.ts` is deliberately **not** gated: those refresh the process's own caches (license, env overrides), not fleet work.

**Per-process refreshes use `startLocalRefresh` (`src/lib/cron/local-refresh.ts`), never the cron manager and never a raw `new CronJob`.** The cron manager runs a job once per fleet, which would leave every other pod's in-memory state stale; a wall-clock cron pattern makes every pod fire in the same second. The helper starts each process at a random offset within one interval (random per process on purpose, unlike the manager's deterministic hash), skips a tick while the previous run is in flight, logs and swallows errors, and unrefs its timers. Its `stop()` handle is what goes in `cronJobs`. It records `infisical.local_refresh.*` on the `InfisicalCore` meter, labelled by `name` as `job.name`, so a new refresh needs no metric code; keep `name` a fixed string. A failing refresh keeps retrying on every tick rather than giving up after N failures, because stopping would freeze the pod's state at whatever it last loaded. The `consecutive_failures` gauge (reset on success) is the alerting signal.

**`runNow(name)` runs a registered handler once, immediately, for tests.** It skips the schedule, slots, leases and run-hash dedupe, so it can run beside a scheduled fire of the same job or another `runNow`. It answers a handler timeout with `GatewayTimeoutError` (the handler may still be running) and an unknown name with `NotFoundError`; only pods that schedule work (`general-workers`) hold registered jobs. Its only caller is `POST /api/v1/admin/cron-jobs/:jobName/trigger` (`admin-router.ts`), which is instance-admin only, hidden from the public docs, and refused unless `ALLOW_CRON_JOB_TRIGGER=true`; only the isolated blackbox suite `tests/suitesisolated/pki/scheduled/` sets it. Do not call `runNow` from product code.

**Why this exists instead of BullMQ repeatables**: cron runs are coordinated across pods via a slot-election scheme (5 participant slots backed by Redis SET NX/PX) plus per-run redlocks, so each fire executes exactly once across the fleet without the orphaned-scheduler / duplicate-execution failure modes the BullMQ `JobScheduler` had. The manager also handles crash recovery via lease TTLs, hang recovery via per-handler timeouts, and bounded exponential backoff that won't overlap with the next scheduled fire.

**Registering a cron job**:

1. Add a new entry to the `CronJobName` registry at the top of `src/lib/cron/cron-job.ts`. All cron names must be defined there — don't pass raw strings.
2. In the owning service/queue file, take `cronJob: TCronJobFactory` as a dependency and call `cronJob.register(...)` from an `init()` (or `start*()`) method:

   ```ts
   import { CronJobName, TCronJobFactory } from "@app/lib/cron/cron-job";

   export const myServiceFactory = ({
     cronJob,
   }: {
     cronJob: TCronJobFactory;
   }) => {
     const init = () => {
       cronJob.register({
         name: CronJobName.MyJob,
         pattern: "*/5 * * * *", // standard cron, UTC
         runHashTtlS: 60 * 60, // how long the run hash lives in Redis
         enabled: !appCfg.isSecondaryInstance, // gate per-deploy if needed
         maxAttempts: 3, // optional, default 3
         handler: async () => {
           /* work */
         },
       });
     };
     return { init };
   };
   ```

3. Add a corresponding alarm in the infrastructure repo so the new job is monitored. Follow the existing pattern in `infisical-shared-cloud/modules/redis_alarms/main.tf` — every cron job must have an alarm defined there. Don't ship a new cron job without wiring up its alarm.

**Handler contract**:

- Each scheduled fire runs exactly once across the fleet: pods race for a per-run redlock, the winner executes the handler, and the others no-op. You don't need in-handler locking to guard against concurrent pods. This covers scheduled fires only: a `runNow` trigger can overlap one.
- Handlers must be idempotent at the boundary of `handlerTimeoutMs` (default 5 min). A timeout marks the run failed-final and waits for the next fire — it does NOT retry the same fire, because the timed-out handler may still be running.
- Failures (non-timeout) retry with exponential backoff (base 30 s, max 5 min) up to `maxAttempts`, but only if the retry would still fit before the next scheduled fire. Otherwise the next fire is treated as the natural retry.
- Long-running handlers should override `handlerTimeoutMs` / `leaseDurationMs` per-entry (must satisfy `handlerTimeoutMs <= leaseDurationMs`).
- **A fire is not picked up at its scheduled time; it is picked up at a deterministic offset past it.** Cron patterns cluster hard, so without a spread one pod claims a dozen handlers in a single tick. Two knobs bound that, both in `cronJobFactory`:
  - **Jitter** spreads pickup, and is _derived, never configured_: a job's window is `JITTER_INTERVAL_FRACTION` (0.25) of its own cron interval, capped by the factory's `maxJitterMs` (5 min), so a `*/5` job gets 75s and anything at or past a 20-minute interval gets the full 5 min. Two things follow from the fraction being below 1: a run can never reach its own next fire, and the first retry always fits (worst case `0.25 x interval + 30s backoff + 1s`, under `interval` for anything above ~41s, and cron cannot fire faster than every 60s). The offset within the window is `sha256(name) % window`, never random: every pod computes a run's eligibility independently and the run id is keyed on the _unjittered_ fire, so a per-pod offset would break the Redis enqueue dedup and the lease logic. Only the pending-zset score carries the offset; the run id and `scheduled_at` are unchanged. Development wiring passes `maxJitterMs: 0` so a job runs when its pattern says. `register` rejects anything but a 5-field pattern: the retry model assumes minute granularity, and a 6-field pattern firing every 30s would have its first retry land past its own next fire. Sub-minute recurring work belongs on a `setInterval` or a queue, as the event outbox relay does.

**When to use cron vs. queue**:

- Scheduled/recurring (every N minutes, daily at X, cron pattern) → `cronJob.register(...)`.
- One-shot or event-triggered work (enqueued from a request handler or another job) → BullMQ queue + worker.
- A cron handler that fans out per-tenant work typically _enqueues BullMQ jobs_ for each unit of work rather than doing the work inline — keep the cron tick fast and let the queue worker handle parallelism and retries for the actual payload.

See `src/domains/platform/gateway/ee/services/gateway-health/health-alert-cron.ts` for a minimal example, `src/services/resource-cleanup/resource-cleanup-queue.ts` for a service with multiple registrations, and `src/ee/services/secret-rotation-v2/secret-rotation-v2-queue.ts` for a cron-tick that fans out into a BullMQ queue.

### Alerting (a domain: reuse it, don't fork it)

Alerting is the platform domain `src/domains/platform/alerting/`: alert CRUD and routes (`/api/v1/alerts`, including `POST /channels/test`), the channel stack (email, Slack webhook, Slack app, Microsoft Teams webhook, webhook, PagerDuty, incident.io), recipients, dedup, history and retention, the daily cron and the `alert-dispatch` queue. It owns `alerts`, `alert_channels`, `alert_channel_recipients`, `alert_channel_memberships`, `alert_history`, `alert_history_target` and `alert_slack_messages`. **Never read or write those tables outside the domain**: ask it through `domains.alerting` (`alertLifecycleService`, `alertRecipientService`, `alertDispatchService`) instead.

**Any new "notify someone when X happens" capability is a provider on this domain.** Do not write a per-domain alert service, channel table or notification cron; that path produces N half-featured implementations (only one of which gets PagerDuty, or dedup, or a test button). `src/services/pki-alert-v2/` is legacy: new PKI application alerts are the `cert-manager.application` provider, and existing PKI Alerts V2 rows keep firing and can still be read and deleted through the deprecated `pki/alerts` and `applications/:applicationId/alerts` routes, but creating and editing them is refused by `LEGACY_ALERT_WRITES_BLOCKED` (`pki-alert-v2-constants.ts`). Certificate code paths still queue it through `pkiAlertV2Queue`, next to the `certificateAlertEventEmitter` call that feeds Alerting (`emit` inside the issuance and renewal transactions, `notify` where there is none and after a revocation commits, so a failed event insert can never roll back a revocation the upstream CA already made). Add features to `/api/v1/alerts`, not to it.

Adding a new alertable resource type:

1. Implement `TResourceAlertProvider` (from `@app/domains/platform/alerting/ce/module`; the contract is in the domain's `ce/services/dependencies.ts` and what each optional hook does is under "Provider hooks" in its `AGENTS.md`) next to the code that owns the resource, with its DAL alongside it, importing only the module's exports. You supply a dot-namespaced `resourceType`, an `events` list (each event carries its own `conditionSchema` and `triggerType`), `buildViewUrl` / `buildPayload` / `targetId`, one discovery method per trigger type you declare (below), and the authorization hooks `assertPermission` and `assertResourceInScope`. Every other hook is opt-in. A provider with resource-bound alerts implements `getResourceNames`, because every alert's audit events carry `resourceName`; resolve IDs inside a condition to names in `getFilters` rather than adding ID filters to another domain's list endpoint; and gate paid channel types in `assertChannelTypesAllowed`, which sees only new, retyped or re-enabled channels so a downgraded org can still edit the alert.
2. Register it with `alerting.registerProvider(...)` (`const { alerting } = domains`) in `src/server/routes/index.ts` (a domain's provider in `src/domains/domains.ts`), before `alerting.start()`, which seals the registry: a later registration throws.

CRUD routes, channels, recipients, encryption, dedup, history, retention, test sends and dispatch metrics come with it. `domains/platform/machine-identities/ce/services/alert-provider/provider.ts` declares both trigger types (`identity.authentication.expiry` scheduled, `identity.authentication.auth-method-changed` event-triggered). `domains/platform/audit-log-storage/ee/services/alert-provider/provider.ts` is the smallest event-only example: stream delivery emits `audit-log.stream.delivery-failed` only on the healthy to failing edge, in the transaction that drops the rows, so the drop, the failing flag and the event commit together, and its alerts are org-wide only, because resource-less alerts only hear events with no `resourceId`.

**Alerting owns no CASL subject.** Each provider reuses its own resource's permissions inside `assertPermission`, so authorization stays with the domain that owns the resource.

**Each event declares how it fires**, and the trigger decides which discovery method the provider owes (`registerProvider` throws at boot when it is missing):

- `AlertTriggerType.Scheduled` → **`findScheduledTargets`**. The daily cron asks what is currently due, and Alerting dedups per `(channel, target)` so a target rediscovered tomorrow is not alerted on twice.
- `AlertTriggerType.Event` → **`findEventTargets`**. The target is already known, so nothing is scanned for and **nothing is deduped across events**: emit only where the thing happened, once. These reach Alerting from the event outbox (below), never from the cron. The input carries the outbox row's whole `payload` next to `targetIds`, so an emitter can add the facts the notification needs and the provider validates them with its own schema at delivery. Don't encode facts into the target id.

**`findEventTargets` reads the primary.** An empty read there is terminal (the event is marked delivered and never asked about again), and the target usually commits in the same transaction as the event, so a replica that hasn't seen the commit loses the notification. The scheduled path may read the replica because tomorrow's scan asks again.

**An event's `projectId` decides which alerts it reaches**: with one, that project's alerts plus org-level ones; without one, alerts bound to the resource in any project, so a resource with no project of its own (an org-level identity) can be watched from a project it belongs to. `assertResourceInScope` checked that binding at create.

**`findScheduledTargets` returns most-urgent-first.** A channel's `maxTargetsPerRun` cap keeps the head of the list and defers the tail, so ordering is what keeps the closest-to-expiry targets from being dropped.

**A `findScheduledTargets` that caps its own row count must honour `alreadyAlerted`.** Alerting passes `{ alertId, channelIds, since }` (the alert's enabled channels and its dedup cutoff), and the provider drops targets every one of those channels already delivered since then, before the limit. Dedup otherwise runs after the fetch, so once more targets are due than the cap, the same head of the list comes back every run, is deduped, and nothing past it is ever alerted. For dedup windows shorter than the scan interval (daily reminders), also order least-recently-notified first. Delivery facts come from `alertDispatchService.listDeliveredTargets`, never from `alert_history`, asked about one page of due targets at a time through its `targetIds`, because an alert's whole delivery history grows with every target it ever alerted on; `scanExpiringCertificates` (`cert-manager-expiring-certificates-fns.ts`) does all of this.

**Deleting an alertable resource does NOT delete its alerts. You have to reap them yourself.** `alerts.resourceId` has **no foreign key** to the resource's table, so nothing cascades, and the row survives as a dangling alert whose "view" link 404s. Reap through `alertLifecycleService.within(sealKnexTransaction(tx))` **inside the delete transaction**, so the reap commits or rolls back with the delete; it is pure DB (no KMS or network), so it is safe there. Picking the wrong method is the bug:

- **`deleteAlertsForDeletedResource({ resourceType, resourceId })`** (or `deleteAlertsForDeletedResources` for many) when the resource **row is gone**. It has **no scope filter** and reaps across every org and project, which is required: the same resource can be watched from another org (a root-org identity invited into a child org).
- **`deleteAlertsForResource({ orgId, projectId?, resourceType, resourceId })`** when the resource merely **left a scope** but still exists. Leaving one project must not drop the org-level alert, and leaving one org must not touch another org's alerts. Omitting `projectId` reaps the whole org, which is what org-membership removal wants.
- **`deleteAlertsByIds(alertIds)`** for alerts that name the resource inside their condition instead of `resourceId`, which the two above never see. Alerting never reads a provider's condition, so the owner locks the candidates with `listAlertsForResourceTypeForUpdate` and decides from each condition. In Certificate Manager, Application delete, CA delete, and Certificate Sync delete all do this through `deleteAlertsTargetingOnlyResource` in `cert-manager-alert-fns.ts` (Application and Certificate Sync delete also call `reapOrphanedPkiSyncAlerts` for sync failure alerts, which filter on applications and syncs together), which takes the condition field and a lookup of the project's resources that still exist, so a provider whose condition lists the IDs of a project's resources can call it too. Take a per-project advisory lock in the delete transaction before it, as `PgSqlLock.DeletePkiApplication`, `PgSqlLock.DeleteCertificateAuthority`, and `PgSqlLock.DeletePkiSync` do (lock order: `DeletePkiApplication` before `DeletePkiSync`). Without it, two concurrent deletes each see the other's resource as still live, and neither removes the alert, though every ID it lists is gone. Select only alerts the resource was the last live target of, because removing the last ID leaves an empty list, which widens the alert to the whole scope; an alert that still names other live resources keeps the deleted ID, which matches nothing.

Wire it into **every** path that deletes or detaches the resource: a hard delete, an org-membership removal and a project-membership removal each need their own reap. For deletes your code never sees (folder, environment or project cascades), add an orphan sweep that pages `alertLifecycleService.listResourceIds` and reaps the ids missing from your own table (`reapOrphanedRotationAlerts`).

**Recipients are cleaned up through `alertRecipientService.within(sealKnexTransaction(tx))`** in the transaction that removes the access: `deleteByPrincipals` when a user is deleted, `pruneOutOfScope` when a user or group leaves an org or project, and `prepareDeletedGroupCleanup` before a group is deleted, since the delete cascades its members away. They read the uncommitted removal. `pruneOutOfScope` re-checks access, so a principal that still has it keeps its rows and calling it unconditionally is safe; `deleteByPrincipals` does not.

Products that notify only through Alerting, and what each must keep:

- **Secret rotation failures go only through Alerting.** The `secret.rotation` provider's single event, `secret.rotation.failed`, is emitted by `rotateGeneratedCredentials` in the transaction that marks a rotation Failed, and only on the final attempt of a scheduled rotation. Admins still get the in-app notification from the `SecretRotationV2SendNotification` job, and the project webhook still fires. The frontend creates a new rotation's alert with a second call after the rotation is saved, so a rotation created through the API has no alert unless the caller creates one. Deleting a rotation reaps its alerts in the delete transaction, and `reapOrphanedRotationAlerts` on the daily rotation cron catches rotations removed by folder, environment or project cascades.
- **Secret scanning notifications go only through Alerting**, with no in-app notification and no notification to the commit author. Its rules live in `src/ee/services/secret-scanning-v2/AGENTS.md`. A product that gives a new resource alerts nobody created builds them with `alertLifecycleService.prepareDefaultAlert`, which skips the permission and recipient checks a user's create runs, and writes them with `within(sealKnexTransaction(tx)).applyPreparedAlert` in its own transaction; prepare before that transaction, since preparing calls KMS.
- **Secret sync failures go only through Alerting.** The `secret.sync` provider's single event, `secret.sync.failed` (`services/secret-sync/secret-sync-events.ts`), is emitted by `secret-sync-queue.ts` in the transaction that marks a sync, import or remove Failed, on its final attempt or when it gives up on lock contention, and carries the action and the failure message. Project admins still get the in-app notification, and the project's Slack and Microsoft Teams integrations still fire, from the `SecretSyncSendActionFailedNotifications` job. The frontend creates a new sync's alert with a second call, so a sync created through the API has no alert unless the caller creates one. A sync whose source folder was deleted keeps its alert, and the provider checks permissions on it without an environment or path, as the sync service does. Deleting a sync reaps its alerts in the delete transaction, and `$reapOrphanedSyncAlerts` on the daily sync retry job catches syncs removed by project cascades.
- **Honey token triggers go only through Alerting.** Every trigger, pushed (`handleTrigger`) or polled (OpenAI), goes through `honeyTokenService.recordTrigger`, which inserts the event, wins the 24-hour cooldown with `tryMarkTriggered` and emits `secret.honey-token.triggered` in one transaction. Don't emit outside it, since event alerts are never deduped. The same win sends project admins an in-app notification (`HONEY_TOKEN_TRIGGERED`); keep it, because it is the only notice a token without an alert gets. Every path that marks a token revoked (`revokeHoneyToken`, `honey-token-cleanup-service.ts`) deletes its alerts in the same transaction, because a revoked token can never fire or be edited. Keep tokens whose environment is awaiting deletion (`includePendingDeletion` on path lookups), since deleting an environment doesn't revoke them; filter out projects awaiting deletion, whose key no longer resolves.
- **Gateway outages go only through Alerting.** Emit `networking.gateway.offline` only inside the `claimOfflineAlerts` claim in `GatewayHealthService.notifyOfflineGateways`, since event alerts are never deduped. Alerts are org-wide only (no `resourceId`), so deleting a gateway has nothing to reap. Read `src/domains/platform/gateway/AGENTS.md` before changing when a gateway counts as offline or how reconnects re-arm the alert.

**Secret access and change policies email their approvers only through their alerts**, using the `approvers` recipient; the in-app and chat notifications stay in the request flow. A policy created through the API has no alerts, so its approvers get no email until one is added, which is why both policy wizards add the requested and bypassed alerts to every new policy. The `secret.access-policy` and `secret.change-policy` providers (`ee/services/secret-approval-policy-alerts/`) hear events from `access-approval-request-events.ts` and `secret-change-request-events.ts`, emitted by `access-approval-request-service.ts` and `secret-change-request-service.ts` in the transaction that creates, advances, decides or bypasses a request (a delegated ServiceNow decision emits after commit, in `notifyDelegatedDecision`). Every event carries the request's `currentStep` as `stepNumber`: `findApprovers` sends a requested event to that step's approvers and any other event to every step's, so moving a request to its next step must emit the requested event again or that step's approvers are never emailed. A change request counts as approved on the review that meets its last unmet step, or when an auto-approval rule approves it. A new way to decide a request must emit the matching event. Deleting a policy (`deleteAccessApprovalPolicy`, `deleteSecretApprovalPolicy`) reaps its alerts in its delete transaction.

Read [`src/domains/platform/alerting/AGENTS.md`](src/domains/platform/alerting/AGENTS.md) before changing the module itself.

### Event Outbox (transactional and generic; alerting is its first consumer)

The Events domain (`src/domains/platform/events/`) writes "this happened" as a row inside the caller's own
transaction, so an event is exactly as durable as the business write. Enqueueing to Redis after commit loses the event
whenever the pod dies or Redis is down in that window. It's not alert-specific:
Alerting's `alertEventConsumer` (`ALERT_EVENT_CONSUMER`) is one consumer on the shared registry, and anything else that needs
at-least-once delivery of a domain event registers next to it. The delegated approval dispatch consumer
(`services/consumers/delegated-approval-dispatch-consumer.ts` in the Approvals domain) is the second: it calls the external
approval system inline from `handle()` and maps the outcome to `Delivered` / `Retry` / `Failed`, with no queue hop.

**Naming:** the outbox is an implementation detail to both sides of it. Emitters pass a `TEventInput`;
consumers implement `TEventConsumer`, receive `TEvent[]` (the CloudEvents envelope) and return
`TEventConsumerResult` with an `EventResultStatus`. Everything comes from
`@app/domains/platform/events/ce/module`. Names with "outbox" in them (the store, queue, cron jobs, metrics,
`EventOutboxStatus`) describe the mechanism and stay inside the domain.

**Who takes what:** code under `src/services/` and `src/ee/services/` takes `eventEmitter: TEventEmitter`
(`@app/lib/knex/event-emitter`) and calls `eventEmitter.emit(events, tx)` with its Knex transaction. A domain
takes `eventEmitterService: TEventEmitterService` and calls `eventEmitterService.within(tx).emit(events)` inside its
`run`, or `eventEmitterService.emit(events)` outside one.

#### How to implement an event

Events are public API: their names and shapes are a contract we can't take back. Read the
[Event Standards and Versioning ADR](https://app.notion.com/p/3c2564692229804b93a1d0ff069016d6) and, for
an event about something being created, updated or deleted, the
[CRUD Event Design ADR](https://app.notion.com/p/3ff5646922298176bd92f298433f7d60). The steps below
summarise them.

1. **Define it with `EventDefinition.define`, in the domain that emits it.** It goes in that domain's `*-events.ts`
   (eg `secret-folder/secret-folder-events.ts`), never in a consumer (see "The event contract belongs to
   the domain" below). The name is `com.infisical.<domain>.<entity>.<action>.v<version>`: lower-kebab
   segments, a singular entity, a past-tense action, and words a customer recognises rather than
   implementation detail. `EventDefinition.define` throws on boot for a name that breaks this. Start at `v1` and
   bump only for a breaking change to `data`; adding an optional field is not one.
2. **Give `data` what a consumer needs to decide whether it cares and to find the thing again, not the
   thing itself.** That is ids, the owning scope (eg `projectId`) and the location where there is one
   (eg `environment` and `secretPath`). Consumers read the current state from the source. Never put
   secret values, credentials or other sensitive content in an event.
3. **For create, update and delete, use one `modified` event per entity.** Its `data` carries
   `modificationType` (`created`, `updated` or `deleted`) and, on an update that changed a field the
   event carries, `previous` with only those fields' earlier values. A change that keeps the entity's id
   is one `updated` event (eg a folder rename). A change that gives it a new id is `deleted` for the old
   id and `created` for the new one (eg a secret move). A delete that cascades is one event for the
   entity deleted, which covers everything beneath it. The secret, folder and secret import events
   (`secret-v2-bridge/secret-events.ts`, `secret-folder/secret-folder-events.ts`,
   `secret-import/secret-import-events.ts`) are the reference.
4. **Emit it in the transaction of the write it describes**, so the event is exactly as durable as that
   write: `eventEmitter.emit([SomeEventV1.build(data)], tx)`, with as many built events as the write
   produced in the one call. Omit `tx` only when there is no such write left to be atomic with (eg after it
   already committed); the insert then runs on its own. Nothing around the emit
   is caught: a swallowed insert failure hands the caller a poisoned transaction (`25P02` on its next
   statement). When several services emit the same event, give it one helper in the domain's events
   file rather than repeating the call.

   ```ts
   await folderDAL.transaction(async (tx) => {
     const folder = await folderDAL.create({ ... }, tx);
     await eventEmitter.emit(
       [
         FolderModifiedEventV1.build({
           folderId: folder.id,
           projectId,
           environment,
           secretPath,
           modificationType: EventModificationType.Created
         })
       ],
       tx
     );
   });
   ```

5. **Consume it with a `TEventConsumer`** whose `subscribesTo` matches the definition's `type` and
   whose `dataSchema` is the definition's `data` schema. Nothing is written for an event no consumer
   subscribes to. Only `subscribesTo` runs before the insert, in memory: whether a customer configured
   anything for the resource is decided in the worker, and a row nobody wanted is marked `Delivered` and
   pruned within a day. If that ever matters for a hot event type, cache inside the consumer rather than
   adding a read to the emit path.

Events named before the ADR (eg `identity.authentication.auth-method-changed`) keep their names until
they move to it.

**Before writing a consumer or changing the outbox itself, read
[`src/domains/platform/events/AGENTS.md`](src/domains/platform/events/AGENTS.md)** (retry ownership,
`isFinalAttempt`, fenced claims, ordering). Register a consumer with `domains.events.registerConsumer(...)` in
`server/routes/index.ts`, before `domains.events.start()`: a registration after it throws. In short: delivery is at-least-once with best-effort ordering,
and one event's failure must never escape `handle` (use `runEventsSerially` / `runEventsConcurrentlyByKey`).

**Adding an event-triggered alert** needs no outbox code: declare the event with
`triggerType: AlertTriggerType.Event`, implement `findEventTargets`, and emit with
`data: { orgId, projectId, resourceType, resourceId, targetIds, ...facts }` where `resourceType` is the
provider's. A
`resourceType` that doesn't declare the `eventType` fails the row terminally with both named, so a bad
emit site shows up in the logs on its first event.

Approval lifecycle events reach the outbox through `TApprovalType`'s `messages.event`, which the Approvals domain
emits inside each transition's transaction (PAM folder alerts use it).

**The event contract belongs to the domain that emits it, not to a consumer.** The identity auth method
event (key, resource type, change enum and payload schema) lives in Machine Identities'
`ce/models/identity-events.ts`, and `buildIdentityAuthMethodChangedEvent`
(`ce/services/helpers/identity-auth-method-event.ts`) builds it. `AuthMethodAdminService` emits it for all 13 auth
methods and the alert provider imports the schema from the model, so neither depends on the other
and a second consumer of the same event has one place to import from. When several services fire the same
event, give it one such helper rather than repeating the `emit` literal: the helper owns the payload shape,
and the provider's test parses what the helper emits with the delivery schema. A bare `updateById` had to
become a short transaction for this; the cache invalidation that follows it stays outside, after commit.

### Org Access Reconcile (second outbox consumer)

Lives in `src/services/org/`: `org-membership-events.ts` (emit helpers for legacy code; the event contracts are
Access Control's, re-exported there), `org-access-reconcile-consumer.ts`
and `org-access-sweep-queue.ts`, with queries on `org-dal.ts`. The rule: **an actor keeps project
memberships in an org only while they have a direct org row there or are in a group that has one.** A user
can reach a sub-org only through a linked root group, so code removing a group membership can't tell by
itself whether the actor still reaches the org.

Rules for code outside the consumer:

- **Every removal of an org path emits its fact event in the same tx**
  (`com.infisical.organization.<group-membership|group-link|group|membership>.removed.v1`, contracts in
  `domains/platform/access-control/ce/services/helpers/membership-events.ts`). Access Control's
  `membershipService.within(tx)` removals emit theirs; legacy paths call the `emit*` helpers in
  `org-membership-events.ts`. Group events snapshot orgs (always via `groupDAL.findGroupOrgIds`) and members
  at removal time, paged at 100 because payloads over 16 KiB roll back the removal.
- **What leaving an org's projects takes away is defined once**, in
  `projectAccessRevokeService.revokeActorsInOrgs`. Don't add another copy of that list.
- **Removing an actor from an org tears down synchronously, through one path per actor kind:**
  `deleteOrgMembershipsFn` for users and `$removeIdentityFromOrg` (`membership-identity-service.ts`) for
  identities. Both tear down only groups the removed org owns; a root group linked into a sub-org belongs to
  the root and survives.
- **Every path that writes a project or resource membership calls `lockAndAssertActiveOrgAccess`**
  (`services/org/org-access-fns.ts`) inside its own transaction, before the write, unless it adds the membership
  through Access Control's `membershipService.within(tx).addMembers` with `parentAccess`, which takes the same lock and
  recheck itself. A new path that grants an
  org path outside Access Control's `groupMemberService` takes `orgDAL.lockActorsForOrgAccess` (root org first, then
  sorted actors, so callers can't deadlock). Org-membership pre-checks outside the transaction stay only for
  their error messages; they don't close the race.
- **Pick the right helper on `org-dal.ts`:** `findActorsWithActiveOrgAccess` ("can we grant now", used by
  every add path and candidate list; a deactivated direct member stays out even if a group holds the org)
  versus `findActorsWithOrgAccess` (ignores deactivation, reconcile
  consumer only, so deactivating someone doesn't reap their rows).
- Group-only members can hold direct project memberships; project invite routes pass
  `skipUsersWithOrgAccess` so they aren't turned into direct org members.
- This is not the enforcement path (token validation already rejects actors without org membership), and
  the daily `org-access-reconcile-sweep` cron is a backstop. End-to-end coverage:
  `e2e-test/routes/v1/org-access-reconcile.spec.ts`.

### Group Membership Writes and Cleanup

- **Add or remove group members only through Access Control's `groupMemberService.within(tx)`**
  (`addMembers`, `removeMembers`), never the group membership DALs: it emits
  `com.infisical.organization.group-membership.removed.v1` and
  `com.infisical.access-control.group-membership.added.v1` in the caller's transaction, and those events are the only
  thing that cleans up or shares keys. User members go through User Accounts' EE `userGroupMembershipService` (see its
  `AGENTS.md` for which entry point each caller uses), which decides pending versus accepted; identity members go
  through `groupMemberService` from `group-service.ts`.
- **What a group exit takes away runs after commit**, in `ee/services/group-membership-cleanup/`: one consumer
  each for privileges (folder grants included), legacy project keys, Agent Vault personal values, alert recipients
  and PAM sessions, plus `group-join-project-key-share` for the add. A removed member keeps those until the consumers
  run (seconds), and one added back before then keeps them. Each consumer re-checks reach under the org-access locks
  (`membershipService.within(tx).lockOrgAccess`), so a replay or either order of add and removal is safe. A new
  cleanup is another consumer there, never a step back in the removal transaction.
- The daily `group-exit-cleanup-sweep` cron is the backstop for an event the outbox gave up on: it re-emits an org
  membership removal for each actor holding privileges, live PAM sessions, Agent Vault values or alert recipient
  slots in projects they no longer reach at all, even when the actor is still in the org. So org removal consumers
  must re-check access rather than trust the event.
- Tests drain the consumers (`settleGroupMembershipConsumers` in `e2e-test/testUtils/groups.ts`, or
  `eventDeliveryService.drain` in integration tests); never sleep.
- Group deletion (`groupService.deleteGroup`) and org exit still tear down synchronously.

### Organization Deletion

Every organization delete (the org's own admin, a server admin, a sub-org's parent) goes through
`orgDeletionService.deleteOrganization` (`services/org/org-deletion-service.ts`), never `orgDAL.deleteById` or
Organizations' `organizationsService.within(tx).deleteOrganization` directly. It runs the cross-table cleanups, then
has Organizations delete the org, which emits `OrganizationModifiedEventV1` inside the delete transaction;
`license-org-deleted-consumer.ts` then tells the license server to cancel the
subscription, retrying through the outbox. A delete that skips the service leaves the customer billing.

### Soft-Delete + Async Cleanup

Resources whose deletion cascades across many/large tables use a **soft-delete + paced async hard-delete** pattern instead of a synchronous cascade in the request path.

Pattern:

- **Soft-delete columns** on the table: `deleteAfter`, `softDeletedAt`, `deletedByActorType`, `deletedByActorId`, plus a **partial index** `WHERE deleteAfter IS NOT NULL` (tiny, ~zero write cost on the live path). The DELETE handler sets `deleteAfter` (one UPDATE) and returns immediately. Set `deleteAfter = now()` for "real delete" UX (reaped on the next worker tick) or `now + grace` for a restore window. The actor pair follows the same `(actorType, actorId)` pattern used by audit logs — extensible to any `ActorType` without schema changes.
- **Hide soft-deleted rows from every read.** Override the `ormify` base `findById`/`findOne`/`find` to append `.whereNull("deleteAfter")`, and add explicit `*IncludingExpired` escape hatches used only by the cleanup worker/restore. Patch all custom read queries too — **especially any count feeding a plan/quota limit** (e.g. `countOfOrgProjects`), or soft-deleted rows wrongly count against limits. For unique columns, keep the value reserved while the row is restorable so a restore brings it back unchanged, and refuse creating or renaming to it with a message naming the pending-deletion holder (environments and Secret Manager projects do this with their slug). On an immediate purge, free it so the resource can be recreated right away (projects rename the slug to `del-<random>`).
- **`Environment.deleteAfter` ≠ `Project.deleteAfter` — filter both.** The two soft-deletes are independent: soft-deleting a project does NOT soft-delete its environments. Many DALs already filter `Environment.deleteAfter` (from the env soft-delete) — that does **not** exclude a soft-deleted *project*'s data. So any **cron / cross-project enumeration** must also filter `Project.deleteAfter`: the rotation/sync/reminder queue queries, and cross-project listings (project/identity memberships, group projects, org product stats). External side effects are the dangerous case — without it, a soft-deleted project's secrets get rotated, synced, or reminded on during the cleanup window. Per-project reads resolved through `projectDAL.findById` are protected upstream (it returns nothing for a soft-deleted project).
- **Cron discovery + paced worker** (cron fans out to BullMQ): the cron selects the oldest `LIMIT N` expired rows (`ORDER BY deleteAfter ASC`) and enqueues one job each with a deterministic `jobId` (dedupe → queue stays bounded at ~N; never enqueue the whole backlog). The worker (`concurrency` + `limiter`) does the actual delete, re-reading via the **primary** under a per-resource lock to defeat replica-lag/restore races.
- **Chunk-deleting child rows: check inbound FKs first.** Reference implementation: `services/secret-v2-bridge/secret-tree-hard-delete-fns.ts` (project/env hard-delete workers).
  - `CASCADE` / `SET NULL` inbound FKs → safe to chunk.
  - `DEFERRABLE NO ACTION` → only if you delete the referencing rows in the **same transaction**; hard-delete paths only (never live deletes).
  - Non-deferrable `NO ACTION` / `RESTRICT` → neither path is safe: it breaks the final cascade too (next bullet). Migrate the FK to `DEFERRABLE INITIALLY DEFERRED` first.
  - Each batch: own transaction + `SET LOCAL statement_timeout`.
- **A non-deferrable `NO ACTION`/`RESTRICT` inbound FK is unsafe under cascading deletes; make it `DEFERRABLE INITIALLY DEFERRED`.** It is checked at end of _statement_, so within one cascading `DELETE` a parent branch can be processed before a sibling branch deletes the referencer, raising "update or delete on X violates FK on Y". When a CASCADE child of the deleted root is itself referenced by `NO ACTION`/`RESTRICT` FKs, declare those FKs `.deferrable("deferred")` so the check runs at COMMIT after the cascade completes (a _direct_ parent delete is still blocked while a referencer remains). Audit **all** inbound `NO ACTION`/`RESTRICT` FKs of such a parent, not just one.
- **Index every inbound FK before chunk-deleting a large table** (see the FK index rule under Database): an unindexed child means one seq-scan _per deleted parent row_, which blows past `statement_timeout`. For a mostly-NULL nullable FK, a partial index `WHERE col IS NOT NULL` serves the cascade lookup at a fraction of the size/write cost.
- **Observe the backlog, not just the queue.** Queue depth caps at the discovery batch size, so it can't reveal the true backlog. Record the discovery result from the cron tick itself (e.g. `infisical.project_cleanup.discovered` / `infisical.project_env_cleanup.discovered` on the `InfisicalCore` meter: last batch size, capped at the discovery LIMIT). **Alert when the gauge stays at the cap** — it means the drain rate can't keep up (raise concurrency/limiter) or a mass-delete is in progress.

### Error Handling

Custom error classes in `src/lib/errors/index.ts`:

- `BadRequestError` (400) — with optional `details` field
- `UnauthorizedError` (401)
- `ForbiddenRequestError` (403) — with optional `details`
- `PermissionBoundaryError` — extends `ForbiddenRequestError`
- `NotFoundError` (404)
- `DatabaseError` (500) — wraps original Knex error
- `GatewayTimeoutError` (504)
- `InternalServerError` (500)
- `RateLimitError`
- `ScimRequestError` — SCIM-specific formatting with schemas and status
- `ClientClosedRequestError` (499, nginx convention) — the client disconnected before the response was written; see below

Global error handler in `src/server/plugins/error-handler.ts` maps these to HTTP status codes and records OpenTelemetry error metrics.

#### Stopping work after a client disconnect

Node keeps running a handler after its client has gone, and a disconnected client usually retries, so a CPU-heavy request that outlives its caller does the full cost again on another pod. Routes whose work can run long after the database reads finish (fan-out over folders, references, or imports) should stop when the connection closes. `GET /api/v3/secrets/raw` and `GET /api/v4/secrets` are examples.

- **Route:** pass `abortSignal: getClientDisconnectSignal(reply)` (`src/server/lib/client-disconnect.ts`) into the service. It aborts only when the socket closes before the response was written, so a normal completion never trips it.
- **Service:** call `throwIfClientDisconnected(abortSignal)` at fan-out points only: before each unit of work that triggers more reads (each reference, each import level, a shared folder load). Don't add one after every `await`; a check that saves a single query for a client that has already left is noise. Checks are cooperative, so an in-flight query or synchronous block still finishes, and a long synchronous block delays noticing the disconnect. Keep the per-item work linear.
- **`Promise.allSettled` fan-outs:** they swallow the rejection, so scan the results with `throwIfAnySettledClientClosed(results)` instead of rechecking the signal. A disconnect mid-fan-out means the result is partial and must not be cached or returned as reference errors; a result that completed before the client left should still be cached so the retry is a hit.
- **Catch blocks** that turn failures into an empty result (a folder that failed to load, a skipped cross-project read) must rethrow `ClientClosedRequestError` first, or the partial state gets cached.

The 499 never reaches the caller. It exists for logs (warn, no stack) and the `error.type="client_closed"` label on `infisical.core.http.error.count`. This is disconnect handling, not a request deadline: a slow client that stays connected is still bounded only by Fastify's 100s socket `connectionTimeout` in `src/server/app.ts`.

### Logging

Uses Pino via `@app/lib/logger`. Always include key identifiers in the message string using `[key=value]` format for log searchability. You may also pass a structured object as the first argument for programmatic access, but the message must be self-contained:

```ts
// Preferred: identifiers in message + structured object
logger.error(
  { sessionId, err },
  `Failed to get connection details [sessionId=${sessionId}]`,
);

// Also acceptable: identifiers in message only
logger.info(
  `getPlan: Process done for [orgId=${orgId}] [projectId=${projectId}]`,
);

// NOT preferred: identifiers only in structured object, not in message
logger.error({ sessionId, err }, "Failed to get connection details");
```

**Never log an outbound URL verbatim — a URL is often itself a credential.** Incoming-webhook providers put the bearer secret in the path (`https://hooks.slack.com/services/T…/B…/<secret>`, Discord, Teams, Telegram) and many APIs accept a token as a query param, so a raw URL in a log line ships a working credential to the log sink. Pass it through `sanitizeUrlForLog` from `@app/lib/logger` first (`src/lib/logger/sanitize-url.ts`): it keeps only the origin, strips userinfo and the fragment, redacts the entire path, and redacts every query value. Token formats can't be recognised reliably, so the path is redacted by default for every host rather than sniffed with heuristics. The global axios response interceptor (`src/lib/config/request.ts`) and `safeRequest`'s dispatch log already do this.

Note that `logger.ts` also has a `redactedKeys` list applied to structured-object fields up to depth three. It only matches by key name, so it does **not** help with a secret embedded in a `url` field.

### Sending email

Send email only through the `smtpService` built in `main.ts`, and never create a second nodemailer transport from
`formatSmtpConfig()`. With `SMTP_OAUTH_*` set, that config carries no credential: route wiring attaches the access
token source (`smtpService.useOAuthAccessTokens`), and it is the only code allowed to call the token endpoint. A
provider that rotates refresh tokens can revoke the old one on use, so every exchange goes through
`smtpOAuthRefreshTokenStoreFactory` (`services/smtp/`), which holds a Redis lock across pods and saves the new token
in `smtp_oauth_refresh_tokens`. A second caller would spend the stored token and lose its replacement.

### Outbound requests to user-configured URLs

**Fetch a URL a user configured through `safeRequest` (`src/lib/validator/safe-request.ts`), never `blockLocalAndPrivateIpAddresses` followed by `request` or another client.** The check and the connection each resolve DNS, so a name that answers a public address to the check and an internal one to the connection gets through. `safeRequest` connects to the IPs it validated. For a client that does not go through axios, pick by what it accepts:
- an agent: `buildSsrfSafeAgent`, but only if the client parses its URL with the WHATWG `URL` parser. The agent pins the checked hostname, and a client using the legacy `url.parse` can read another host from the same string (`http://127.0.0.1%61.example` is `127.0.0.1` to it), which skips the pin. jwks-rsa is one: give `JwksClient` a `fetcher` from `buildSsrfSafeJwksFetcher` instead of a `requestAgent`.
- a lookup function (openid-client): `ssrfSafeLookup`, with `validateAndPinUrl` on each URL first because Node skips the lookup for an IP literal host (not `validateSsrfUrl`, which rejects bracketed IPv6 literals), and a dedicated agent without keep-alive because a pooled socket skips it too (see `domains/platform/user-federation/ee/clients/oidc/client.ts`).
- neither (ldapjs): `buildSsrfSafeUrl`, which puts a validated IP in the URL and keeps the certificate check on the original name.
  A caller that checks the host with `verifyHostInputValidity` instead passes the addresses it returns to `buildUrlForValidatedHost`.
- a command-line client that takes the address separately (smbclient and rpcclient `-I`): `validateAndPinUrl`, then pass the address from `pickValidatedAddress`.

Do not hand such a URL to a vendor SDK that makes its own requests; it follows redirects and resolves the host again, so call the API through `safeRequest`. To prove a client is pinned, use `src/lib/validator/dns-rebinding.test-utils.ts`, whose DNS answers differently at validation and at connect.

The one declared exception is `standaloneExternalKmsProviders` (Azure Key Vault KMS in migrations and scripts, which run without the env config `safeRequest` reads); see `src/domains/platform/kms-core/AGENTS.md` before copying it.

**Responses to `request` and `safeRequest` are capped by default** at `DEFAULT_MAX_RESPONSE_BYTES` (`src/lib/config/request.ts`), counted after decompression.
- Raise `maxContentLength` per call, with a comment saying why; `maxContentLength: -1` only for a long-lived stream the caller bounds itself.
- Never build a raw `axios.create` for a user URL; it does not get the cap.
- Match a cap breach with `isResponseTooLargeError`, not the error text.

### Certificate soft delete

**Before changing certificate deletion, the expiry cleanup job, renewal or certificate syncs, read
[`src/services/certificate/AGENTS.md`](src/services/certificate/AGENTS.md).** For code elsewhere:
- Delete only through `softDeleteCertificates` (`certificate-fns.ts`), so the row stays. The only hard deletes
  are the `ON DELETE CASCADE` foreign keys `certificates.caId` and `certificates.projectId`, when a CA or a
  project is deleted.
- A new query over `certificates` filters `whereNull("deletedAt")` unless it deliberately shows deleted rows.
- Deletion is not revocation: CRL and OCSP keep deleted certificates, the licence quota still counts an
  issued one until it expires or is revoked, and a deleted certificate is never renewed
  (`assertCertificateNotDeleted`).

**A delete someone asks for goes through `certificateService.deleteCert`**, never straight to
`softDeleteCertificates`, because `deleteCert` is where an Application's deletion approval policy holds the
request (`cert-deletion` type). Only an approved request deletes through `deleteApprovedCertificate`. Not
gated, by decision: the expiry cleanup job (`certificate-cleanup-queue.ts`), and CA and project deletion,
which remove certificates through those foreign key cascades.

### PKI error messages

Certificate Manager errors are written for an agent fixing its own request: quote the value sent, give the allowed
values or limit, and say the next step in product words (no projects, templates or subscribers). A not-found message
names the list or search endpoint to call for the right ID; other messages name no API paths. An app connection
not-found is the exception and names no endpoint, because `/api/v1/app-connections/<app>/available` sits outside the
Certificate Manager routes and lists that product's connections only when given a project ID.
- Throw the shared constructors instead of writing a new message for a case they cover:
  `certificate-authority/certificate-authority-errors.ts`, `certificate-common/certificate-errors.ts` and
  `certificate-profile/certificate-profile-errors.ts`.
- Join policy violations with `joinPolicyViolations` or `describePolicyViolations` (`certificate-policy-fns.ts`), so
  every path that runs the policy check returns the same text, and quote literal policy values with
  `quotePolicyValues`.
- A certificate, CA, policy or profile that belongs to another organization answers the same 404 as a missing one,
  whether it is looked up by ID or named in another request: call `assertPkiResourceInActorOrg`
  (`certificate-common/pki-org-scope-fns.ts`) before the permission check, which would otherwise answer a foreign ID
  with a 403 and so confirm that it exists.

### Certificate revocation: CRL and OCSP

**Before touching `certificate-authority-ocsp` or `certificate-authority-crl`, read
[`src/ee/services/certificate-authority-ocsp/AGENTS.md`](src/ee/services/certificate-authority-ocsp/AGENTS.md).**
One rule binds code elsewhere: **any new path that revokes a certificate must bump
`internal_certificate_authorities.ocspGeneration` in the same transaction as the status write** (as
`revokeCert` does), or cached OCSP responses keep answering `good`. A job that revokes on a signal from an
outside system, where the CA hasn't revoked yet, calls `certificateService.revokeCertAsPlatform` (the
upstream CA call, OCSP bump, syncs and alerts) instead of writing `status` itself, writes the `REVOKE_CERT`
audit log with the `PLATFORM` actor, and calls `rebuildCrlsAfterPlatformRevocations` once per batch, since
`revokeCertAsPlatform` never rebuilds the CRL itself. A sync that mirrors a revocation the CA already made (the
DigiCert revocation sync) writes `status` through `signerService.revokeWithCertificate`, never directly, so every
signer on the certificate is revoked, its open requests canceled and its revocation settled in the same transaction.

**A revoke someone asks for goes through `certificateService.revokeCert`**, never straight to
`$performRevocation` or a CA's revoke call, because `revokeCert` is where an Application's revocation
approval policy holds the request (`cert-revocation` type). Only an approved request revokes through
`revokeApprovedCertificate`. Not gated, by decision: revocations that come with another action (signer
delete, DigiCert reissue), ones that record an upstream fact (the DigiCert revocation sync), and ones an
outside system asks for through `revokeCertAsPlatform` (the Microsoft Intune revocation sync).

### Who changed a certificate's status

The certificate details page shows who revoked, renewed or deleted a certificate and how
(`services/certificate-common/certificate-change-attribution.ts`), and nothing fills it in after the fact:
- A revocation through `$completeRevocation` takes a required `revokedBy`. A path that writes `status: revoked`
  itself (the DigiCert revocation sync) also writes `revokedByActorType` and `revokedVia`.
- A revocation the CA reports it had already made is the CA's, not the requester's: pass the upstream result through
  `$revocationAfterCa`, which credits the CA with reason Unspecified. A code signing revocation that waits for DigiCert's approval stores its requester on the signer
  revocation row (`requestedBy*`) and completes with it.
- A deletion passes `actorType` and `via` to `softDeleteCertificates`, and the name through `$softDeleteCertificate`.
- A renewal records the requester on the certificate request that produces the replacement (`requestedBy` on
  `createCertificateRequest`), because the link to the original is written in many places, often by a job with no
  actor. A new renewal path that creates its request without `requestedBy` shows "Not recorded".
- Resolve the actor's name (`toStoredCertificateChange`) before the transaction, never inside it.

### Internal CA key sources

An internal CA's signing key lives in Infisical (`keySource: infisical`, encrypted private key) or
outside it. Every external source (HSM, AWS KMS) is a provider in
`services/certificate-authority/ca-key-source/`, registered in `caKeySourceServiceFactory`, and
implements four things: `supportedKeyAlgorithms`, `assertCanUse` (permission to use the connection),
`createKey` (entitlement check, then key creation; returns the columns to store) and `buildSigner` (returns a `TCaSigner`, usually through
`buildExternalCaSigner`, which swaps a remote signature into structures built with a throwaway key).
CA creation and `getCaSigner` branch only on Infisical versus external, so adding a source means a
provider, a `CertKeySource` value, an arm in `certificate_authority_secret_key_source_chk`, and the
wizard option. Every external source stores its key in the generic `externalKeyId` and
`publicKeySpki` columns, and cloud KMS sources reach the key through `appConnectionId` (HSM through
`hsmConnectorId`). Each provider's `describeKey` builds the key fields of the CA read response and
the CA create and delete audit events, which is how the API still exposes an HSM CA's
`externalKeyId` as `hsmKeyLabel`.
Releasing a key is two-phase, through `prepareKeyReleases`. The provider's optional
`prepareKeyRelease` resolves what it needs (AWS KMS decrypts the connection and builds its client)
before the CA rows are deleted, and the returned function runs after the delete commits. The order
matters: a project hard delete cascades away project-scoped connections and the project KMS key in
the same transaction. Keys are released on CA delete, on project hard delete, and when CA creation
fails after its key was made. AWS KMS schedules deletion with a 30-day window; HSM keeps its key. A
failure is logged, never thrown, so the original outcome stands.

An internal CA doesn't sign a CSR request with the CSR's self-signature algorithm just because the CSR
used it, because a CSR from another key family (an ECDSA CSR to an RSA CA) would be refused. A CSR
request through a profile (`$signCertificateFromProfile` and ACME's approval branch) picks the algorithm
with `resolveCsrSigningAlgorithm` (`services/certificate-common/certificate-issuance-utils.ts`), passing
it `caKeySourceService.getRequiredSignatureAlgorithm`. The order is the key source's required
algorithm, the profile's default, the CSR's algorithm when the CA key can produce it, then the CA key's
default. Policy-check and store that result, not the CSR's algorithm: approval issuance signs with the
stored value. Renewal keeps the original certificate's algorithm, so don't route it through
`resolveCsrSigningAlgorithm`.

### DNS providers for CA domain validation

ACME DNS-01 and DigiCert domain validation write TXT records through the same DNS app connections.
A new `AcmeDnsProvider` also needs an entry in `DNS_TXT_RECORD_PROVIDERS`
(`services/certificate-authority/dns-providers/dns-txt-records.ts`), whose `getZone` returns the provider's
canonical zone id, and in `DNS_CNAME_RECORD_PROVIDERS` (`dns-providers/dns-cname-records.ts`, ZeroSSL CNAME
validation), or the backend type-check fails. Any CA that keeps an app connection id inside its JSON
`configuration` must be covered by the delete guard in `AppConnectionsService.deleteAppConnection` (as
`ConnectionUsageStore.hasExternalCaValidatingThrough` does, under a row lock on the connection), because no foreign key stops the connection from being deleted under it.

### Cross-signed CA certificates and issued chains

An internal CA holds at most one cross-signed certificate (`certificate_authority_cross_signed_certs`),
managed by `ee/services/certificate-authority-cross-signed-cert/`. Every leaf issuance path builds its stored chain with `getIssuedCaCertChain` (`certificate-authority-fns.ts`),
which swaps in the copy. Trust-anchor endpoints (CA certificate download, AIA, EST cacerts, SCEP GetCACert)
keep using `getCaCertChain`, so they still return the self-signed CA.

### OIDC issuer (outbound workload identity federation)

`services/oidc-issuer` signs short-lived JWTs that cloud providers exchange for access tokens, so a
connection needs no stored client secret. Each org is its own issuer at
`/api/v1/oidc-issuer/organizations/<orgId>`, with public discovery and JWKS routes under `.well-known`.
The issuer URL and each consumer's `sub` format are one-way doors: customers copy both into their provider.

- **Keys are reserved `sign-verify` `kms_keys` rows named `oidc-issuer-*`, not a new `keyUsage`.** The
  CMEK router accepts any `KmsKeyUsage`, so a new value would be creatable through the public API.
  Customers cannot create reserved keys, which is what makes the name prefix safe.
- **Keys are created on the first sign, never on a JWKS fetch**, so existing orgs need no backfill.
- **The second newest key signs.** The newest is published a full 24h period before it takes over, and
  rotation keeps at most three keys. It runs under a Redis lock, so no database connection is held while
  RSA keys are generated; the lock is renewed while it runs, and nothing is written once it is lost.
- **The JWKS is cached in Redis for 10 minutes**, because building it decrypts every key on an anonymous
  route. The 24h lead makes a stale set safe. Empty sets are never cached, in Redis or over HTTP.
- **Fresh keys are read on the primary.** Signing and the JWKS a rotation caches pass a `tx` to
  `getPublicKey` and `signWithKmsKey`, because a read replica may not have a key created moments earlier.
- **Every signed token is audit logged** (`issue-oidc-token`, with the connection's ID and name) inside
  `signToken`, so a new consumer gets it for free and never logs on its own.
- **Connections sign for their own ID only.** `signToken` takes the connection, not a subject, and builds
  `app-connection:<id>` itself, and the token is only ever sent to the provider's token endpoint, never
  returned to a caller. Never let a caller choose the ID: a deleted connection's ID would
  regain whatever the provider still trusts. So the connection is created first, without a token exchange,
  and reconnecting verifies it once the customer has added the federated credential. Every Entra-backed Azure
  connection has a `managed-identity` method built on `cachedManagedIdentityAccessToken`
  (`domains/platform/app-connections/ce/clients/shared-azure/client.ts`), which takes the resource's scope and caches
  the access token in the credentials like the secret-based methods do. A new one also adds its method to
  `addAppConnectionFederatedCredential`.
- **A project connection's token also carries `project_id`**, taken from the connection row like the subject, so
  a provider can trust every connection in one project (GCP binds `principalSet://.../attribute.project_id/<id>`).
  Org-level connections send no `project_id`. GCP `workload-identity-federation` is the second consumer; it signs
  a new token for every exchange, because GCP rejects a token by when it was issued.
- **Tokens last 5 minutes unless the consumer passes `ttlSeconds`** (capped at 1 hour). Raise it only for a
  provider that gives its access token the signed token's expiry: GCP does, so it asks for 15 minutes, which is
  how long one operation can run without a service account. Azure exchanges the token once for its own access
  token, so it keeps the short default, as Microsoft recommends for assertions.
- **The API returns the values the customer copies.** Connection responses carry
  `credentials.federatedCredential` (issuer URL, subject, audience), built on every read by
  `addAppConnectionFederatedCredential` and never stored, so the UI and Terraform read them rather than rebuild them.
  The issuer is null when `SITE_URL` is unset, so reading a connection never fails on it.

### KMS public key publishing (JWKS per key)

A sign-verify CMEK can publish its public key as a JWKS at `/api/v1/kms/keys/<keyId>/jwks.json`, unauthenticated,
for verifiers such as Okta `private_key_jwt`. `kms_keys.isPublicKeyPublished` turns it on through the key's `PATCH`.

- **Publishing needs `publish-public-key` on top of `edit`.** Only admins get it by default, like `export-private-key`.
- **Unpublished, disabled and missing keys all return the same 404**, as does a key in a project pending deletion,
  so the URL never confirms that a key exists.
- **The `kid` is `<keyId>:v<version>` and can never change**, because tokens already carry it. Sign-verify keys have
  one version today; when they get versioning, the same URL serves the versions still being verified, and that is
  how rotation is meant to work. RSA JWKs omit `alg`, since the key signs RS* and PS*. ML-DSA can't be published.
- **The JWKS is cached in Redis for 60 seconds** and cleared by every update and delete in `cmek-service`. Changes
  made elsewhere, such as KMIP, show within that TTL.
- KMS ECDSA signatures are DER, so an ES* JWT signed through the sign API needs its signature re-encoded as raw R||S
  before a JWKS verifier accepts it.

### Resource Limits (everything is bounded)

Every row a tenant can create and every field a tenant can send needs an upper bound.

- **Bound every field in Zod, on every instance.** Every string and array in a request body gets a plain `.max()`, matched to the column width where there is one (see [`CODE_QUALITY.md`](CODE_QUALITY.md)). A `bytea`, `text` or `jsonb` column has no width, so the route is its only bound. Put it on a request schema only: responses are validated too, so a bound on a shared response schema turns rows written before it into 500s (`identityMetadataListInputSchema` and `identityMetadataResponseSchema` are separate for this reason). The number of entries in a secret's `secretMetadata` is left uncapped on purpose; each key and value is still bounded.
- **Cap every count.** A create (or restore) path that adds rows resolves the org's limits and calls their `assertWithin` with a count per the parent the rows hang off (org, project, folder). Domain code calls `licenseService.getResourceLimits(orgId)` (the `ResourceLimits` model in the License domain, which throws a `RuleViolationError` named `ResourceLimitExceeded`); legacy services call `getResourceLimits(licenseService, orgId)` from `src/lib/resource-limits/`. Resolve the limits before opening a transaction, since a plan cache miss calls the License Server, and pass them in to code that runs inside one. Count before the insert, on the primary: with the transaction's `tx`, or through `countOnPrimary` when none is open, because a replica can lag behind the caller's own last create. Skip the count when `max(...)` returns null, so self-hosted and orgs whose plan lifts the cap pay no query. Do not take a lock for a cap: a burst of concurrent creates can end a few over, which is accepted. The caps apply on Infisical Cloud only, and only to rows a user creates directly: never to rows an IdP sync (SCIM, LDAP, OIDC, GitHub), an agent (`registerGateway`, `registerRelay`) or the system writes, and never to a resource billing already bounds (seats, identities). Where the parent is shared across products (projects per org, project templates per org), check only when the new row is `secret-manager` and count only `secret-manager` rows, so a KMS project or Secret Scanning's lazily created project is never refused. A per-org cap counts the root org and all its sub-orgs together (`actor.org.rootOrgId`, `countActiveByTypeInOrgTree`), or every sub-org would get its own copy of the limit. A new cap needs a `ResourceLimit` member, a `PlanLimit` member and optional plan field, and a mapping entry in `feature-mapping.ts`, all named with the owner's prefix: `secrets` in `secretManagerMappings` (`secretsWebhooksPerProjectLimit`, License Server key `secrets_webhooks_per_project_limit`), `pam` in `pamMappings` (`pamFoldersPerOrgLimit`), `pki` in `certManagerMappings` (`pkiApplicationsPerOrgLimit`), or `platform` in `platformMappings` (`platformGroupsPerOrgLimit`). The License Server key is catalog data, not code: create the feature (number, `null` default) in the License Server admin before setting values on plans. A per-org PAM cap counts rows in the PAM projects of the whole org tree (`pamProjectIdsInOrgTree`), and a per-org PKI cap counts rows in the Certificate Manager projects of the whole org tree (`certManagerProjectIdsInOrgTree`, `assertCertManagerOrgResourceLimit`); see [`src/domains/certificates/cert-manager/AGENTS.md`](src/domains/certificates/cert-manager/AGENTS.md) for where each PKI cap is checked. Environments per project use the existing `environment_limit` (`PlanLimit.Environments`), not a `secrets_*` cap. Folders per environment (`secrets_folders_per_environment_limit`, `countByEnvId`) counts folders the user created. The root folder is created with the environment, and a reserved replication folder is hidden and already bounded by the imports-per-folder cap, so neither counts. A move within the same environment does not grow that count, so it is not checked.
- **Check only where the count grows.** Never on read, list, update or delete, so a tenant already over a new cap keeps what it has and can still clean up.
- **Count caps apply only on Infisical Cloud** (`getConfig().isCloud`, the flag that makes plans come from the License Server) and sit on top of `PlanLimit`, which is null on most paid plans and so does not protect the database. Field bounds and folder depth (`MAX_FOLDER_DEPTH`) apply everywhere.
- **Rows written as a side effect** (versions, commits, history, events, tokens) need a retention job or a per-parent cap before they ship.
- **Secret sizes are capped on Infisical Cloud only.** `SECRET_SIZE_LIMIT_MODE` (`off` by default, `observe` logs and counts `infisical.secret.size_limit.exceeded.count` without refusing, `enforce` refuses) applies only when `isCloud`, so a self-hosted instance stores whatever its users send; every refusal goes through `refuseOverSizeLimit`, and code that queries a folder's size only for the check skips the query unless `isSecretSizeLimitActive()`. `SECRET_VALUE_MAX_BYTES` bounds one value and `SECRET_FOLDER_MAX_BYTES` bounds a folder's secrets (names, values, comments and metadata, subfolders excluded) in separate buckets: the shared secrets, and each user's personal overrides, each held to the cap on its own so a user's overrides never compete with the shared secrets a team decides on or with another user's (`sumSecretBytesInFolder` returns `TFolderBytes`, checked with `assertFolderBytesWithinLimit`), both checked from the stored ciphertext in `secret-v2-bridge/secret-size-limit-fns.ts` without decrypting. `fnSecretBulkInsert`, `fnSecretBulkUpdate`, the reference rewrites after a rename or move (`fnUpdateSecretLinkedReferences`, `fnUpdateMovedSecretReferences`) and point-in-time rollback and revert (`processSecretChanges`) all run them, so code that writes `secrets_v2` rows any other way must call them too. The update, rewrite and rollback checks run after the write and throw to roll it back, so they need a transaction (`tx` is required on those functions for that reason). An operation that applies several writes to one folder in one transaction (change request merge, `processNewCommitRaw`, replication, a move or duplicate that both creates and overwrites) passes `deferFolderSizeCheck` and checks the final size once with `startDeferredFolderSizeCheck`, or a replacement that ends smaller is refused halfway; a folder whose secrets a change policy deletes only at merge is measured without them. One that rewrites references more than once (a batch of renames, a move, a merge) passes the same `collectRewrites` map to every rewrite and checks it once with `assertRewrittenSecretsWithinSizeLimits` (passing the folders it checks itself in `deferredFolderIds`), and collects their syncs in `deferredSyncs` to send after commit with `queueDeferredReferenceSyncs`, so a refusal later in the transaction never notifies anyone and a sync that fails to queue never reports a committed change as failed. Only values a provider generated after it already changed the credential (secret rotation) pass `providerGeneratedValues`: they skip the folder limit, because refusing them would leave the provider and the stored secret out of sync with nothing to undo it, and their value limit never drops below `PROVIDER_GENERATED_VALUE_MIN_LIMIT_BYTES` (64 KB), so a lowered setting can't fail a real credential while an absurd one is still refused.

### Enterprise (EE) Features

Enterprise code lives in `src/ee/`:

- `src/ee/services/`: service modules (access approval, audit log, dynamic secrets, external KMS, KMIP, PAM, PKI, SCIM, secret approval/rotation/replication, etc.; SAML, OIDC, LDAP and GitHub org sync are User Federation's)
- `src/ee/routes/v1/`, `src/ee/routes/v2/` — EE route files

EE routes register before community routes so they can override/extend endpoints. Licensing lives in the License domain (`src/domains/platform/license/`, read its `AGENTS.md` first). For feature gating take `licenseService: TLicenseService` and call `getPlan(orgId)`: check with `plan.has(PlanFeature.Rbac)` or refuse with `plan.assert(PlanFeature.Rbac)`, which names the feature in the error, and check numeric limits through `plan.exceeds(PlanLimit.X, used)`, never by reading the field. For usage take `usageMeteringService: TUsageMeteringService`: `emit(orgId, Meter.X)` after a metered write commits, `syncSeats(orgId)` after a member change commits. License never joins your transaction: read `getSeatUsage(orgId)` before opening it and check with `seatUsage.assertAvailable(plan)` inside it.

Encryption (the root key, KMS keys, org and project data keys, HSM, external KMS keys, root key rotation) lives in the KMS Core domain (`src/domains/platform/kms-core/`, read its `AGENTS.md` before touching it): take the service you call, named with a `kms` prefix so it reads as KMS in a deps list: `kmsDataKeyService: TKmsDataKeyService` (org and project cipher pairs, key ids, backups), `kmsKeyService: TKmsKeyService` (KMS keys and cryptography with them) or `kmsRootKeyService: TKmsRootKeyService` (root key, cookie signing key, rotation). Inside a transaction you hold, call it through `within(sealKnexTransaction(trx))` (`kmsDataKeyService.within(...).createCipherPairWithDataKey(...)`) so the keys it creates commit or roll back with your rows; outside one, call the service directly.

**PAM**: Before working on any `pam-*` service or router, read [`src/ee/services/pam/AGENTS.md`](src/ee/services/pam/AGENTS.md) for a high-level map of the PAM backend — module layout, permission model, and non-obvious invariants. It is intentionally a concept map, not a spec: read the referenced code for implementation detail. If you add a feature, keep any addition there brief (a concept or invariant, not code mechanics).

**Certificate request failures and retries**: before changing how an issuance job, CA module or approved issuance fails, retries or resumes a certificate request, read [`src/services/certificate-request/AGENTS.md`](src/services/certificate-request/AGENTS.md).

**Certificate discovery**: before working on `pki-discovery-*` or `pki-installation-*`, read [`src/ee/services/pki-discovery/AGENTS.md`](src/ee/services/pki-discovery/AGENTS.md). Linux Server discovery splits work between the backend and the gateway's certificate scanner in the CLI repo, and keystore passwords live on installations, not jobs.

**Agent Vault**: the same applies to the `agent-vault-*` services and routers; the concept map is [`src/ee/services/agent-vault/AGENTS.md`](src/ee/services/agent-vault/AGENTS.md). Agent Vault projects are user-created like any other project type, but their roles collapse to admin or member like PAM's, they have their own identities meter, and they stay out of the billable-project count. So a branch on `ProjectType.PAM` for metering, predefined roles or the billable-project count usually needs an Agent Vault arm too; one about the implicit project does not.

**Secret Scanning** is single-project (see the root `AGENTS.md`): `secret-scanning-v2-project-bootstrap.ts` creates the project with the org when it has a creator to make admin (like PAM), `secret-scanning-v2-project-resolver.ts` picks the active project and lazily creates it, with every org admin as project admin, for older orgs and for orgs created from the admin console, whose admins are only invited after the org exists, and routes that take `projectId` read `req.internalSecretScanningProjectId`. A data source covers the resources it has rows for (added by a user or discovered from a push); its `config` only says where to look (Bitbucket workspace, GitLab group), never which resources, so scans, "included" state and GitLab account-scope webhooks all key off rows. Stored configs may still carry the old `includeRepos` / `includeProjects` keys, which nothing reads.

**Secret scanning scans, findings and GitHub pull request checks**: before changing scan triggers,
`secret-scanning-v2-queue.ts`, how findings are saved or triaged, or the PR check flow, read
[`src/ee/services/secret-scanning-v2/AGENTS.md`](src/ee/services/secret-scanning-v2/AGENTS.md). The queue stays
provider-agnostic: provider behavior goes behind hooks on the data source factory, never a provider check in the
queue.

**Dynamic secret lease secrets needed at revoke time go in `dynamic_secret_leases.encryptedLeaseData`**, never in `externalEntityId` or `config` (both plaintext, and `externalEntityId` is returned by every lease route and logged in audit events). A provider opts in by listing the `create()` `data` keys in `persistedLeaseFields`; the lease service encrypts them with the project's SecretManager key and every revoke path passes them back as `metadata.leaseData`. Lease routes return `SanitizedDynamicSecretLeaseSchema` so the column never reaches a response. Secret _config_ fields are listed separately in `DYNAMIC_SECRET_SECRET_FIELDS` (`providers/redact.ts`), as dotted paths so nested secrets work (`clientAuth.clientSecret`): reads strip them via `redactStoredInputs`, and an update that omits one keeps the stored value via `restoreOmittedSecretFields`, because the update merge is shallow.

**Deleting a honey token row without revoking it leaks its provider credential** (an AWS IAM user, an OpenAI service account). Revocation needs the project KMS
key, so it must run before the project is gone (`honey-token-cleanup-service.ts`): folder and environment
deletes leave a folderless row (`folderId` is `SET NULL`) that the `HoneyTokenCleanup` queue
(`honey-token-cleanup-queue.ts`) reaps, and
`deleteProject` and `deleteOrganizationById` revoke and mark the rows revoked before deleting, leaving the rows
to the `projectId` cascade (so a failed delete leaves them, correctly marked revoked).

**OpenAI honey tokens** (`ee/services/honey-token/openai/`) need no org setup: each token's `config` names its
connection and project (`connectionId`, `openaiProjectId`). A token goes in a project created with it
(`newOpenAIProjectName` on create) or in one another token of the same org already uses with the same connection
(`isOpenAIProjectInUse`); refuse any other, because a decoy key can read everything in its project and only
Infisical's own rows can vouch for one. Create the project only inside `createCredentials`, after every other check,
since OpenAI projects can only be archived. Token create queues the lockdown (`queueOpenAIHoneyTokenProjectLockdown`),
one request per model setting every rate limit to 0; nothing waits on it, since the key's $1 spend limit covers the
gap and every poll reruns it. It stops every key in the project, so refuse a project holding keys honey tokens didn't
create (`findOpenAIProjectKeysNotFromHoneyTokens`). A cron queues one `HoneyTokenOpenAI` poll per connection and
project with active tokens, which reads each key's `last_used_at` (set by any request, even a refused one) and
records problems, including a failed poll, in `lastCheckError`. Triggered tokens are not polled, since a key reports
only its first use, so their project is no longer locked down again either. Never call OpenAI with a decoy key, even
to test the lockdown, since that spends its only signal; check the project through the admin API
(`checkOpenAIHoneyTokenProject`). Call OpenAI's admin API through `createOpenAIAdminClient`
(`services/app-connection/openai/openai-admin-client.ts`), which turns every Axios error into an
`OpenAIRequestError`; an Axios error carries the admin key in its request headers and loggers print errors whole. The connection has no foreign key
from the token, so `deleteAppConnection` refuses to delete one an unrevoked token uses (`countHoneyTokenUsage`).
Revoke through the token's own `connectionId` and `openaiProjectId`, treating a 404 or `project_archived` as already
revoked, or revocation and cleanup fail on every retry.

**Gateways: there is only one generation.** Gateway v1 (`ee/services/gateway`, `lib/gateway`, the QUIC
transport over `@infisical/quic`, and `/api/v1/gateways`) is gone; the Gateway domain
(`src/domains/platform/gateway`) is the whole story, including the tunnel and the gateway agent client, reached through `gatewayConnectionService.withProxy` and `.agent` (read `src/domains/platform/gateway/AGENTS.md` first). What
survives is DB-only, and deliberately: the `gateways`, `org_gateway_config` and `project_gateways` tables
and the `gatewayId` columns on `dynamic_secrets`, `identity_kubernetes_auths` and
`identity_auth_templates` are still populated but never read or written, so the removal stays revertible.
Those three tables' `TableName` members exist for that reason alone.

Two consequences when touching a gateway dial path. Resolve the gateway with
`gatewayConnectionService.getPlatformConnectionDetailsByGatewayId`, and when it returns nothing **throw**
(`getMissingGatewayMessage` from the gateway `ce/module`) rather than continuing: every one of
these call sites sits in front of an `if (gatewayId)` guard whose else-branch dials the target host
directly, so falling through turns a dangling gateway reference into a silent bypass of the network
boundary the gateway exists to enforce. And `app_connections.gatewayId` is **not** a v1 column — unlike the
three above it never grew a `gatewayV2Id`, so that one column carries v2 ids and must stay.

**Any new path that attaches an individual gateway must call `gatewayAttachService.assertIndividualGatewayAllowed`**
next to its `AttachGateways` check. It enforces the
org-level `requireGatewayPools` setting. Pass the gateway the resource already had as `previousGatewayId`,
because clients re-send unchanged values on every save and resources created before the setting was turned
on must stay editable. The check reads the setting, not the plan, so it keeps applying after a downgrade.
Only exempt a mode that refuses pools outright, the way gateway Kubernetes auth in Gateway review mode does
(`gatewayAttachService.assertKubernetesProxyAttachable`), or the policy removes that mode entirely.

**Gate gateway features on `capabilities`, never on `cliVersion`.** The version comes from the gateway's
`User-Agent`, which anyone holding its credential sets, and source builds report `devel`; it is for display.

**An app connection method can authenticate as its gateway and store no credentials**, as Kubernetes
`gateway-service-account` does. List such a method in `ConnectionMethod.authenticatesAsGateway`
(`domains/platform/app-connections/ce/models/connection-method.ts`) instead of branching on the app in
`AppConnectionsService`: that check is what validates the connection again when its gateway changes, because a
different gateway is a different credential, and `requiresGateway` (same class) includes every method it lists, which
is what refuses to create the connection without a gateway or pool and refuses to remove it. List an app or method that
needs a gateway for another reason in `requiresGateway` itself. Have the method's validator return `{}`, so nothing the caller sent as credentials is stored.
If a method's stored credentials are sent to the gateway itself (Kubernetes `service-account-token` sends its token
in the scan request), list it in `handsCredentialsToGateway` in the same class: an update that moves the
connection to another gateway or pool must carry the credentials again, or anyone who can edit the connection and
attach a gateway they control could read credentials the API never returns.

### Recording Audit Logs

Code in a domain records through `auditLogRecorderService.record(actor, { projectId?, event })` from the audit log
domain, after its transaction commits, and never reads the plan, the project's retention or the audit settings: the
actor context's `audit` key supplies them. Legacy code keeps calling `auditLogService.createAuditLog`, which goes
through the same recorder. Read `src/domains/platform/audit-log-core/AGENTS.md` before changing either.

An event that names a certificate records its ID, serial number, common name or certificate request ID under a key
already listed in `domains/certificates/cert-manager/ee/models/certificate-log-filter.ts` (`certId`, `certificateId`, `serialNumber`,
`commonName`, `certificateRequestId`, ...), or adds the new key there. The audit log `certificate` filter matches only
those keys, so an event that uses any other key drops out of the certificate's history without an error.

### Audit Log Storage

Audit logs live in **one** store at a time. When a ClickHouse client is configured and
`CLICKHOUSE_AUDIT_LOG_ENABLED` is on (its default), Audit Log Storage's ingestion
(`domains/platform/audit-log-storage/ee/`) writes only to ClickHouse and Postgres `audit_logs` receives nothing new. So **read audit logs only through Audit Log Storage**, which picks the
store once: `auditLogQueryService` for the audit log pages and the MCP server, `auditLogAnalyticsService` for insights
and audit reports. Never query `audit_logs` or ClickHouse yourself. A reader that only queries Postgres goes silently
empty on ClickHouse instances, with no error anywhere; that is how the project insights cards broke. Org-wide counts
read ClickHouse whenever it is configured, so check `auditLogAnalyticsService.supportsOrgWideCounts()` before asking
for one. Postgres rows
written before the switch are not backfilled, and readers do not merge the two stores.

Two things to get right in a ClickHouse aggregate. `createdAt` is a `DateTime64(6)` with no column
timezone, so pin day grouping and bound parameters to `'UTC'` or they follow the server's timezone. And
the table is a `ReplacingMergeTree`: a retried batch inserts the same `id` twice and the copy goes away
only at some later merge, so read with `FINAL` when an exact count matters.

### Secret Read Activity

`ee/services/secret-read-activity/` answers "who has read this secret" from its own month-partitioned
`secret_read_activity` table, not audit logs. Its design is documented in the module's code comments. Two
rules for code elsewhere: a secret read route calls `recordRead` / `recordBulkRead` with `void` (it never
throws and must not slow the read), and the table is pruned by dropping partitions, never with `DELETE`.

### Secret Read Limits

Read [`src/server/plugins/AGENTS.md`](src/server/plugins/AGENTS.md) before changing `secrets-org-budget.ts` or
`secret-read-concurrency-limit.ts`, or adding a route that returns secret values. Rules for code elsewhere:

- A route that lists secret values runs the secret load inside `server.secretReadSlot(req, reply)`, passed to the
  service as `secretReadSlot`, so permission checks and 304s are never counted. It also takes
  `server.secretsOrgBudget(req, reply)`, calls `check()` inside the slot before `readSlot(work, opts)`, and
  `charge(countReturnedSecrets({ secrets, imports }))` after the service returns. Never charge before the read: the
  cost is unknown until the secrets load.
- A route that returns one secret by name passes `secretImportSearchSlot(orgBudget, readSlot)` as `secretReadSlot`,
  so only the import search of `getSecretByName` is checked and charged.
- An MCP tool that reads secrets follows the same rules, calling both decorators with `req` alone because a tool has
  no reply: a refusal comes back as a tool error, so `$getToolErrorMessage` must keep passing `RateLimitError` and
  `ServerBusyError` messages through.
- A service in the slot calls `reportSize(secretCount)` as soon as the count is known and before decryption, or a
  large read is admitted at the default weight. A `catch` around it must rethrow `ServerBusyError`, or a refusal
  turns into a cache miss and a full reload.
- Never label the secret read metrics with the organization; the warning log carries the `orgId`.

### Free Text in Audit Events

A name, reason, comment or justification can carry ANSI escapes, bidi overrides or zero-width
characters. They are valid JSON but rewrite a terminal line, reorder text in a SIEM, or make two values
look identical. Two layers handle them, both built on `src/lib/validator/log-safe-text.ts`:

- **The route rejects them.** Wrap any free-text field that reaches an audit event in `auditSafeText`
  (`src/server/lib/schemas.ts`), so the caller gets a 422 naming the problem and can fix the input:

  ```ts
  name: auditSafeText(z.string().trim().min(1).max(255)),
  reason: auditSafeText(z.string().trim().max(500), { allowMultiline: true }).optional(),
  ```

- **The sink strips them.** `toAuditLogRow`
  (`src/domains/platform/audit-log-storage/ee/services/audit-log-ingestion/to-row.ts`) runs actor and event metadata
  through `sanitizeLogPayload` and `ipAddress`, `userAgent`, `projectId` and `projectName` through
  `sanitizeLogText`. They strip control, ANSI, bidi and zero-width characters, turn CR and
  U+2028/U+2029 into LF, drop lone surrogates (Postgres jsonb rejects them, failing the whole batch),
  and suffix metadata keys that collide after cleaning (`email~2`) instead of dropping one. This covers
  what the API cannot reject (IdP claims, user agents, legacy rows), so do not strip values yourself
  before logging.

Rules for the route check:

- **`allowMultiline: true` for textarea fields** (reasons, comments, justifications). It keeps tab, LF
  and CR; single-line fields reject them.
- **Keep the bound inside the wrapper.** `auditSafeText` takes a `ZodString`, so `.max()`, `.trim()` and
  `.min()` go on the inner schema and `.optional()`, `.nullable()` and `.describe()` go outside.
- **Only validate a value the caller is setting.** A schema check on an editable field blocks every edit
  of a row that already holds a legacy value, because clients resend the whole body. For updates, check
  in the service with `containsLogUnsafeCharacters` and `LOG_UNSAFE_TEXT_MESSAGE`, and only when the
  value differs from the stored one, as `identity-service.ts` and the `ProjectTemplate` model (`domains/platform/project-management/ee/models/project-template.ts`) do.
  Write-once fields (approval comments, justifications, break-glass reasons) can use the schema directly.
- **Never put it on a response schema.** Stored rows predate the check and would fail serialization.

### Audit Log Event Classes and Settings

Every `EventType` belongs to exactly one class in
`domains/platform/audit-log-core/ce/models/event-class.ts`: `management`, `authentication`,
`authorization` (only `PERMISSION_DENIED`), or `data-access`. The class is derived from the event
type at write and read time, so stored rows carry no class column. **A new event type is
`management` unless you add it to one of the explicit lists**, and `event-class.test.ts`
fails if a type lands in two lists. Reads, lists, dashboards, insights views, CMEK use operations
and the dynamic secret lease lifecycle are data access; VIEW_AUDIT_LOGS and privileged session
lifecycle are management on purpose.

The classes in `CONFIGURABLE_AUDIT_LOG_EVENT_CLASSES` (authentication and authorization) can be turned off per scope;
management and data access are always recorded. Scopes do not inherit: an org (root or sub-org) has its own
rows for org-level events, each project has its own rows for its events, and a scope without a row uses
the default in `AUDIT_LOG_EVENT_CLASS_DEFAULTS` (authorization off). The rows live in
`audit_log_settings` (one per scope and class, `projectId` null for the org scope) behind Audit Log Storage's
`auditLogSettingsService` (`domains/platform/audit-log-storage/ee/services/audit-log-settings/`). Recording reads them
through `auditRecordingSettingsService`, whose `getEffectiveSettings(orgId, projectId?)` caches per scope, not per
org: one key for the org's rows plus `shouldUseNewPrivilegeSystem`, one key per org and project
(`{}` when it has no rows), read together in one `MGET` for 10 minutes. Never build a value that
holds every project in an org, since every event would fetch and parse it. Each write clears only its own scope's key, and
the lookup never throws: a failure records everything.
Enforcement is Audit Log Core's `AuditLogPolicy`, which reads the switches from the actor context's `audit` key
(filled by `server/lib/audit-config-source.ts` from `getEffectiveSettings`, once per request), so a batch of events
costs one read. Suppressed events are dropped silently and do not count on the dropped counter. The always-recorded
classes are enabled before any row is looked at, the settings response reports them as enabled, and the update
methods reject any request that names one, so the change that turns a class off is itself always recorded. An update
is a full replacement: `PUT` must name every class in
`CONFIGURABLE_AUDIT_LOG_EVENT_CLASSES` exactly once, and the service deletes the scope's rows and
inserts the new set, so there is no merge with what was stored before.

`PERMISSION_DENIED` is recorded by the `onError` hook in
`src/server/plugins/audit-log-permission-denied.ts` for every CASL `ForbiddenError` and
`PermissionBoundaryError` (not `ForbiddenRequestError`, which verifyAuth and plan gates also throw),
only for orgs on the new privilege system whose plan has audit log retention, and collapsed per
actor, project, action, subject, route and method for one minute. `recordPermissionDenied` on the
audit log service never throws to the request. Because a legacy org can never record a denial, the
settings update methods reject a request that turns the authorization class on for one
(`EventClassOverrides.fromUpdate`), and the UI locks the toggle with a link to the upgrade, so the
restriction is surfaced in the API error, the response's `shouldUseNewPrivilegeSystem`, the UI, and
the docs rather than stored as a setting that does nothing.

The collapse itself is generic. `createCollapsedAuditLog` on the audit log service takes any
`TCreateAuditLogDTO` plus `collapseKeyParts` (the event type is always part of the key) and an
optional `collapseWindowSeconds` (default 60). The first event per key is written at once and
schedules a delayed `AuditLogCollapsedFlush` job; repeats inside the window only bump a keystore
counter scoped to that window's start (which the window key holds as its value, so consecutive
windows and a late flush never share a counter), and the job writes one summary event with `suppressedRepeats`, `suppressedFrom` and
`suppressedUntil` in its metadata when the window closes, so a burst that stops is still accounted
for. To collapse another event, call it instead of `createAuditLog` and add
`TAuditLogCollapseSummary` to that event's metadata type so the summary fields are typed.

`CERTIFICATE_ISSUANCE_FAILED` is recorded by `recordCertificateIssuanceFailure`
(`services/certificate-common/certificate-issuance-audit-fns.ts`), collapsed the same way, and it
never throws. The synchronous paths record it only when the caller passes `auditLogInfo` to
`issueCertificateFromProfile`, `signCertificateFromProfile`, `orderCertificate` or `renewCertificate`,
so a new route that issues certificates must pass it. ACME and SCEP record their own failures with
their own actor, so they must not pass `auditLogInfo` to those methods. When code that created a
certificate request rethrows, `tagErrorWithCertificateRequest` links the event to that request.
Asynchronous failures are recorded by `recordCertificateRequestFailure`
(`services/certificate-request/certificate-request-fns.ts`) with a `PLATFORM` actor. Mark a request
failed through `certificateRequestService.updateCertificateRequestStatus`, which records it once on
the transition out of pending, or call `recordIssuanceFailure` if you write the status yourself.

### Server Plugins

Key plugins in `src/server/plugins/`:

- `error-handler.ts` — global error handling with OpenTelemetry metrics
- `fastify-zod.ts` — in-house Zod-to-OpenAPI transformation
- `audit-log.ts` — request audit logging to queue
- `api-metrics.ts` — OpenTelemetry metrics collection
- `inject-rate-limits.ts` — per-route rate limiting
- `secrets-org-budget.ts`: decorates `server.secretsOrgBudget(req, reply)`, the per-root-org budget for reading secrets; see `src/server/plugins/AGENTS.md`
- `secret-read-concurrency-limit.ts`: decorates `server.secretReadSlot(req, reply)`, which counts the secrets list requests hold in memory on the instance, held until the wrapped work finishes even if the client disconnects, and in enforce mode refuses a request the instance has no room for with a 503 and `Retry-After: 1`; see `src/server/plugins/AGENTS.md`
- `secret-scanner.ts` / `secret-scanner-v2.ts` — secret scanning webhooks
- `serve-ui.ts` — frontend asset serving
- `swagger.ts` — Swagger/OpenAPI UI and the spec routes, served in production from the files `npm run build` writes
- `maintenanceMode.ts` — maintenance mode middleware
- `ip.ts` — IP extraction and validation

### Telemetry / Metrics

OpenTelemetry metric setup lives in `src/lib/telemetry/`. Instruments are defined in `metrics.ts` (resolved lazily so they bind to the real MeterProvider installed by `instrumentation.ts` after boot).

**Meter split by cardinality:**

- **`InfisicalCore`** — the meter for all new metrics. A strict attribute allowlist (`INFISICAL_CORE_METER_ATTRIBUTES` in `telemetry-attributes.ts`) is applied via an SDK View, so **only bounded labels survive** — HTTP method, parameterized `http.route` template, and low-cardinality enums. This is the choke point for our own call sites: any attribute passed at a call site that isn't in the allowlist is silently dropped.
- **Legacy `Infisical` / `API` / `SecretSyncs` / `PkiSyncs` / `Integrations`** — carry unbounded per-actor labels (`HIGH_CARDINALITY_METER_NAMES`). Disabled wholesale via `OTEL_DROP_HIGH_CARDINALITY_METERS=true` in multi-tenant/cloud.
- **`@opentelemetry/instrumentation-http`** — the second allowlist (`HTTP_INSTRUMENTATION_METER_ATTRIBUTES`). `instrumentation.ts` defaults `OTEL_SEMCONV_STABILITY_OPT_IN` to the stable HTTP semconv, because the old conventions label the server metric with the raw `Host` header. An operator's explicit `http/dup` is honoured instead (it is the OTel migration path, emitting both name sets while dashboards move over), which is why the allowlist also carries the old `http.method` / `http.status_code` / `http.flavor` / `http.scheme` names — without them the dup'd metric arrives with an empty attribute set. The `net.*` host and peer names stay off the list in both conventions.

**Recording is fire-and-forget.** Every `.add()` / `.record()` and every `record*Metric` helper is wrapped in `safely()` in `metrics.ts`, so a broken exporter, a bad instrument name, or a config read before `initEnvConfig()` can never throw into the code being measured. A measurement is an observation of the work, never a step in it — so call sites do not need their own try/catch, and must not treat a metric as something that can fail. The swallow is silent because the logger is itself initialised from config.

**A new instrument goes on `InfisicalCore` and carries only bounded attributes.** The per-actor labels on the legacy meters are a deliberate exception, not a precedent: they are allowed only through `highCardinalityMeter`, so that `OTEL_DROP_HIGH_CARDINALITY_METERS` can switch them off. Do not put unbounded attributes on any other meter, and do not acquire a meter outside `src/lib/telemetry/` — Oxlint blocks both `@opentelemetry/*` imports and `getMeter` access there, so use `highCardinalityMeter` for per-actor instruments and `resolveCoreMeter` for `InfisicalCore` observable gauges.

The gate has to sit at the call site because **a `DROP` aggregation does not bound memory; only an attributes processor does.** The SDK filters attributes _before_ hashing them (so the allowlist View is bounded) but consults the aggregator _after_ (so a dropped data point has already been keyed by its full attribute set). Under cumulative temporality — which `OTEL_EXPORT_TYPE=prometheus` mandates — `TemporalMetricProcessor` then retains one entry per distinct attribute set, with no cardinality cap, for the lifetime of the process. A meter whose data points are dropped therefore still leaks heap if anything records to it, which is why the flag stops the recording (`shouldRecordHighCardinalityMetrics` in `metrics.ts`) _and_ the View strips attributes. With the flag off — the self-hosted default — that retention is the operator's informed choice; the tradeoff is documented in the monitoring guide.

**Rules for InfisicalCore metrics:**

- **No per-tenant / per-actor identifiers** as labels — no org id, user id/email, identity id, ip, user agent, request id, or free-form values (e.g. environment slug). These scale series count with customer count, which breaks CloudWatch's 1000-datapoint-per-OTLP-request limit and drives per-GB ingestion cost. Use the **audit log table** for per-org / per-actor breakdowns.
- Adding a new label means adding it to the allowlist in `telemetry-attributes.ts`. Only add **bounded** keys (fixed enums / static route templates), and document why.
- `http.route` must be the parameterized template (`req.routeOptions.url`), never the raw request path. `api-metrics.ts` skips routes generated by `@fastify/static` for the same reason: in `STANDALONE_MODE` `serve-ui.ts` registers it with `wildcard: false`, so every built asset gets its own route and `http.route` would be a content-hashed filename.

### PostHog Product Analytics

`src/services/telemetry/telemetry-service.ts` captures product events, separate from the OpenTelemetry metrics above. **Before changing `POSTHOG_AGGREGATED_EVENTS` or the Redis stream aggregation, read [`src/services/telemetry/AGENTS.md`](src/services/telemetry/AGENTS.md)**: removing an event type from that list orphans its buffered shards, and the drain must never discover events by key pattern.

### Instance Root Encryption Key (rotation)

`ENCRYPTION_KEY` wraps the in-DB root key in `kms_root_config` and is rotatable; KMS Core owns it (see
`src/domains/platform/kms-core/AGENTS.md`). Two rules for code elsewhere:

- **`KMS_ROOT_CONFIG_UUID` always holds the active key** so app versions predating rotation can boot. New
  code never looks a root config row up by id or by `kekLabel`; it trial-decrypts (sentinel, staged, retained).
- **Migrations must never call `*WithRootEncryptionKey` or `buildSecretBlindIndexFromName`**: KMS Core starts in a
  migration without the legacy key snapshot (`startStandaloneKmsCore`), so they fall back to the environment key,
  which on a rotated instance is wrong: decrypts fail the auth tag and encrypts silently write unreadable rows.
  Oxlint blocks this under `src/db/migrations/`.

### Database Configuration

Knex config in `src/db/knexfile.ts`. Loads `.env.migration` then `.env`. Supports `DB_CONNECTION_URI` or individual host/port/user/name/password fields. Optional SSL via `DB_ROOT_CERT` (base64-encoded CA cert). Connection pool: min 2, max 10. Migrations table: `infisical_migrations`. Separate audit log DB supported via `auditlog-migration:*` scripts. ClickHouse for analytics (optional).

Migrations in `src/db/migrations/`. Auto-generated Zod schemas in `src/db/schemas/`.

A data migration that opens a project's key (`createCipherPairWithDataKey` and the like) must catch a failure on a
project whose key is on an external KMS, log the project and skip it, and rethrow any other failure. A customer's KMS
can refuse this instance (revoked access, a role that trusts another account), and a throw stops every API pod from
booting. `20261216120000_add-secret-approval-policy-approver-alerts.ts` shows the pattern.

## Wiring a New Feature (Checklist)

1. Create service module in `src/services/<name>/` (or `src/ee/services/<name>/` for EE) with DAL, service, and types files. New capabilities can be a domain in `src/domains/` instead (see [`src/domains/AGENTS.md`](src/domains/AGENTS.md))
2. If adding DB tables: create migration via `npm run migration:new`, run it, then `npm run generate:schema`
3. Wire in `src/server/routes/index.ts`: instantiate DAL → instantiate service → add to `server.decorate("services", {...})`
4. Create router in `src/server/routes/v<N>/` (or `src/ee/routes/v<N>/` for EE) and register it
5. Plan the blackbox tests in the root `tests/` suite (see "Every API change gets a blackbox test plan")
6. Bound the new resource: a count cap on its create path and a `.max()` on every input field (see "Resource Limits")
7. Review the whole change against [`CODE_QUALITY.md`](CODE_QUALITY.md)
8. Add an upgrade impact fragment if a working self-hosted instance or API client would behave differently after upgrading (see "Self-Hosted Upgrade Impact" in the root `AGENTS.md`). This applies to fixes and refactors too, not only new features.
9. Run `make reviewable-api` to verify lint + types
