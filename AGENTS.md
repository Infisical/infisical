# AGENTS.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Temporary: v3 and v4 frontends run side by side

Until v3 is removed, make every user-facing frontend change in both v3 and v4: pages, components, copy, forms, validation, permission gating, routes and links, and fields a page shows, including ones a backend change adds. v4 is `frontend/src/pages/v4/`, built on Cipher with its own rules (see [v4 app](frontend/AGENTS.md#v4-app-srcpagesv4)); v3 is every other page under `frontend/src/`.

- A change to a hook or API type under `frontend/src/hooks/api/` does not reach v4 by itself. v4 pages read data only through `useV4Adapter(domain)`, so also update that domain under `frontend/src/pages/v4/data/<domain>/`: the adapter contract (`contract*.ts`), the live wiring (`live*.ts`) and a demo fixture (`demo*.ts`).
- When the v4 route for a page is still a `readiness: "none"` stub rendering `NotPortedPage`, make the change in v3 only and don't port the page.
- When a change has no counterpart (an unported v4 stub, a v4-only switch or Cipher pin, a v3 page v4 has no equivalent of), add a line to the PR description that starts with `No counterpart:` and says why, naming the stub route when there is one.
- Reviewers block PRs that cover only one side without that line.

## Essential Commands

- `make reviewable-api` / `make reviewable-ui` — lint:fix + type:check (run before PRs). Neither checks [`backend/CODE_QUALITY.md`](backend/CODE_QUALITY.md); review backend changes against it yourself.
- `cd backend && npm run migration:new` — create new DB migration
- `cd backend && npm run generate:schema` — regenerate Zod types from DB after migration changes
- `make test-api-unit` / `make test-api-e2e` — run the Node backend suites in the FIPS image CI uses, against a throwaway database. Narrow with `SPEC=<pattern>`. See `backend/AGENTS.md` for why running `npm run test:e2e` directly can destroy your dev data.
- `make test-api-integration`: run the `src/domains/` integration tests on real Postgres via Testcontainers (needs Docker). Narrow with `SPEC=<pattern>`.

Both backend and frontend use `@app/*` as path alias to `./src/*`.

## Repository Structure

Infisical is an open-source secret management platform. Monorepo layout:

```
infisical/
├── backend/               # Fastify 4 API server (see backend/AGENTS.md)
├── frontend/              # React 19 SPA (see frontend/AGENTS.md)
├── wasm/                  # Rust crates compiled to WASM for the frontend (see wasm/<crate>/AGENTS.md)
├── e2e/                   # External Playwright suite — gates prod deploys against gamma (see e2e/AGENTS.md)
├── tests/                 # Go blackbox suite — real containers, HTTP only (see tests/AGENTS.md)
├── docs/                  # Documentation site (Mintlify-based)
├── upgrade-impact/        # Self-hosted upgrade notes: per-PR fragments and the release aggregator
├── build-versions.env            # Versions pinned across several Dockerfiles (see Dependency Policy)
├── docker-compose.dev.yml        # Local dev (PostgreSQL, Redis, backend, frontend, Nginx)
├── docker-compose.prod.yml       # Production deployment stack
├── docker-compose.e2e-dbs.yml    # E2E test databases (Oracle, SAP, Snowflake, etc.)
├── Dockerfile.standalone-infisical       # Standalone image (frontend + backend)
├── Dockerfile.fips.standalone-infisical  # FIPS-compliant standalone image
├── .github/               # CI workflows, PR template
└── AGENTS.md               # This file
```

- **`backend/`** — Fastify 4 API server, TypeScript, PostgreSQL via Knex, BullMQ queues. See [`backend/AGENTS.md`](backend/AGENTS.md) for architecture, patterns, and commands.
- **`frontend/`** — React 19 SPA, Vite 8, TanStack Router + React Query, Tailwind CSS v4. See [`frontend/AGENTS.md`](frontend/AGENTS.md) for architecture, patterns, and commands.
- **`wasm/`** — Rust crates that compile to WASM for the frontend. Generated bindings are committed under `frontend/src/lib/<crate>/` so the frontend builds without a Rust toolchain. Each crate has its own `AGENTS.md` with the rebuild command (e.g. [`wasm/ironrdp-decoder/AGENTS.md`](wasm/ironrdp-decoder/AGENTS.md)) — run it after any change to that crate's `src/` or `Cargo.toml` so source and bindings stay in sync.
- **`docs/`** — Product documentation site. Has its own Dockerfile for building. Reference docs for up-to-date feature descriptions and API usage.
- **`e2e/`** — Playwright suite that runs against a deployed environment (gamma) between deploy and prod promotion. Distinct from `backend/e2e-test/` (in-process Vitest). Failure blocks every prod-deploy job. Covers SCIM + SAML flows (SP-initiated, IdP-initiated, deactivation, response rejection) against a mock IdP we control — see [`e2e/AGENTS.md`](e2e/AGENTS.md) for the harness and the one-time gamma bootstrap.

- **`tests/`** — Go blackbox suite. Boots a real Infisical in Docker and talks to it over HTTP only, so the tests depend on the API contract rather than the server's source. Distinct from `backend/e2e-test/` (in-process Vitest, compiled against the Node source) and from `e2e/` (Playwright against a deployed gamma). `make test-suites` from `tests/` runs everything; see [`tests/AGENTS.md`](tests/AGENTS.md) before writing one.

Enterprise features live in `backend/src/ee/` (services and routes), registered before community routes so they can override/extend them.

### Self-Hosted Deployment

Infisical supports self-hosted deployment via Docker. Key considerations:
- **`Dockerfile.standalone-infisical`** — single-container image with both frontend and backend; used for simple deployments.
- **`Dockerfile.fips.standalone-infisical`** — FIPS 140-2 compliant variant for regulated environments. Be strict about not introducing dependencies that break FIPS compliance.
- **`docker-compose.prod.yml`** — production compose with backend, PostgreSQL, and Redis.
- New backend dependencies should be evaluated carefully — they affect container size, FIPS compliance, and the encryption boundary. Check `docs/` for self-hosted deployment documentation when in doubt.

### Self-Hosted Upgrade Impact

**When your change means a self-hosted operator has to do or know something to upgrade, add a fragment in the same change, without being asked.** Create `upgrade-impact/changes/<short-kebab-case-name>.yaml`, fill it in for an operator (what is different for a running instance and the exact step to take), and tell the user you added it. Each release collects the fragments added since the previous one into the upgrade notes operators read, and nobody reviews the whole release for impact afterwards, so a change with no fragment ships unannounced.

Decide by effect, not by the kind of change: **would an instance that works today, or a script calling its API, behave differently after the upgrade with nobody changing anything?** A `fix` or `feat` counts when the answer is yes. Most past notes came from those: a new limit or validation that refuses input the API used to accept, an endpoint or response field that moved, a feature that now needs a license, a notification that reaches different people.

Write one when the change:
- removes or changes an API, CLI flag, default or behavior that existing setups rely on, including a new limit, validation or status code on an existing route (`breaking`);
- removes, renames or newly requires an environment variable, or changes its default (`config`; check every edit to `backend/src/lib/config/env.ts`);
- changes the Docker image, entrypoint, ports, startup order, or the Postgres or Redis version required (`deployment`);
- adds a migration that rewrites or backfills a large table, deletes or merges data, or cannot be rolled back (`database`);
- makes rolling back unsafe, or misbehaves while pods of the previous version still run during a rolling deploy (`known-issue`);
- leaves anything else an operator should check before or after upgrading (`known-issue`).

Write none when the answer is no: new features and endpoints, fixes to behavior nobody could rely on, refactors, docs, changes that only affect Infisical Cloud, and ordinary additive migrations (a table, a nullable column, an index, built concurrently or not), which the release lists by itself. A fragment on every change would bury the ones that matter.

A change with several separate effects gets one fragment per effect, each a thing an operator acts on by itself. Keep `description` and `action` to one or two sentences each: a release prints the fragment as a single bullet in a list operators read before upgrading, and a long one gets skimmed along with its neighbors. Say what changes and what to do, name the endpoint, variable or limit involved, and leave out how the code works, why the change was made, and cases that need no action. When you touch `env.ts`, a migration, a Dockerfile, or the request or response schema of an existing route and decide no fragment is needed, say so and why in your final message, so the author can overrule it.

Read [`upgrade-impact/changes/README.md`](upgrade-impact/changes/README.md) before writing one or deciding a borderline case: it has the format, the meaning of each `impactLevel`, an example per category, and the changes that look like they need a fragment but do not. Start the file with `make new-upgrade-impact-fragment NAME=<short-kebab-case-name>` and check it with `make validate-upgrade-impact-fragments`. Never edit, rename or delete a fragment that is already on `main`: the release pull request deletes the ones it collected, and until it merges a moved file is counted again and an edit never ships.

In the pull request description, tick exactly one box under "Self-hosted upgrade impact": **Yes** when the PR adds a fragment, **None** otherwise. `validate-pr-description.yml` fails when the box and the files disagree, when a PR marked `Breaking` (or titled with `!`) adds no fragment, or when a PR edits or renames a fragment already on its base branch. It only comments, without failing, when a PR that ticks None touches env, Docker or migration files, or when a PR deletes a fragment.

### Dependency Policy

`build-versions.env` holds versions that several Dockerfiles install, currently the bundled
Infisical CLI. Each Dockerfile keeps a matching `ARG` default so external builders (Northflank,
Render, a plain `docker build`) work without passing anything, and CI and compose override it from
that file. `check-dockerfile-pins.yml` fails a PR when the defaults drift from it, so change the
file and the `ARG` defaults together.

Both `backend/` and `frontend/` enforce a minimum release age of 7 days for npm packages (configured via `.npmrc` in each directory). This means `npm install` will only resolve package versions published at least 7 days ago, as a supply-chain security measure.

The backend installs with the npm bundled in Node 26 (11.x), which skips dependency install scripts unless `allowScripts` in `backend/package.json` approves them. The install still succeeds when a script is skipped, so a native addon that was not approved fails only when it is first `require`d. When adding or bumping a dependency with an install script, run `npm install-scripts ls` and approve or deny what it lists (`npm install-scripts approve <pkg>`).

## Cross-Cutting Patterns

### Backend Code Quality

**Read [`backend/CODE_QUALITY.md`](backend/CODE_QUALITY.md) for every backend change, and check the change against it before calling the work done.** This applies to all work under `backend/`: new features, refactors, bug fixes, and reviews alike.

It is a floor, not an exhaustive standard: user-understandable error messages and no pointless 500s, explicit validation on every API input, correct pagination when calling third-party APIs, avoiding deadlock conditions on a small connection pool (thread `tx`, keep transactions short), REST-aligned API interfaces (flag deviations for the author to confirm rather than implementing them silently), and audit log events an admin can actually read.

That list describes what the guide currently covers; it is **not** a test for whether the guide applies. Do not skip it because a change does not look like one of those topics. Read it, then decide which items are relevant.

### Code Comments

**Default to no comments.** One earns its place only by explaining *why*: a non-obvious constraint, a workaround, an ordering dependency, or logic that looks wrong until you know the reason.

Never write: narration restating the next line; section headers inside a function (`// --- validation ---`); change history (`// Added retry logic`, `// NEW`); references to plans, tickets, PRs, or reviewers; docstrings restating the signature; commented-out code.

Before finishing, delete any comment you added that only says what the code says.

### Product Analytics

Read [`ANALYTICS.md`](ANALYTICS.md) before adding or changing product analytics. Every event has one owning producer: the frontend records UI exposure and intent, the application backend records accepted commands it can establish, and the system of record records durable outcomes. Define stable dimensions, cardinality, firing conditions, and dashboard consumers before implementation.

### Design System & Voice

The v3 visual system (colors, typography, components, layout) and product voice/content tone are documented in [`DESIGN.md`](DESIGN.md). Read it before producing new UI or user-visible copy.

### Documentation

**Use the `docs-style` skill for any work under `docs/`** (`.agents/skills/docs-style/`). It carries the procedure for the [Documentation Style Guide](docs/STYLE_GUIDE.md): what belongs on a page, and the sentence-level review pass Vale cannot check.

If the user wrote or edited the docs prose themselves, don't just accept it. Tell them the `docs-style` skill can run the review pass over their changes, and offer to run it.

The style guide covers writing for users (not implementers), Mintlify component usage, cross-referencing, page structure, the sentence-level writing rules in section 5, and the bolding and UI conventions in section 11.

The CLI reference (`docs/cli/reference.mdx`) is generated from `docs/cli/reference-source/*.yaml`: edit the YAML, run `make cli-reference`, and commit both. Never edit `reference.mdx` by hand; `check-cli-reference.yml` fails the PR when it doesn't match the YAML. See [docs/CONTRIBUTING.MD](docs/CONTRIBUTING.MD#editing-the-cli-reference).

Run `make lint-docs-branch` after any change under `docs/`. It runs [Vale](https://vale.sh) over the docs and enforces the mechanical half of the style guide: sentence case in headings and frontmatter titles, product and vendor spellings, spelling against a curated vocabulary, `$` prompts in code blocks, and em dash density. See [docs/CONTRIBUTING.MD](docs/CONTRIBUTING.MD) for how to extend the vocabulary or suppress a rule. It lints only the `.mdx` files the branch touched; `make lint-docs` checks every page. The `Check docs style` GitHub workflow runs that same script, so local and CI agree by construction. Every rule except `Infisical.EmDashes` reports at error level, including `Infisical.UIActions` (click/tap where the verb should be select) and `Infisical.Contractions`, so the run fails if either one reports a finding. `Infisical.EmDashes` reports at warning level and never changes the exit code -- read the printed output, not just the status. Note that Vale cannot see prose indented four or more spaces inside components -- roughly half of this repo -- and reports nothing about what it skipped, so a clean run does not mean a nested page was checked.

### Auth & Permissions

Auth modes (JWT, IDENTITY_ACCESS_TOKEN, SCIM_TOKEN, OAUTH) are extracted in `backend/src/server/plugins/auth/`, which also builds `req.actor`: the actor context (`TActorContext`: the principal and the org) that services take as `actor`, and checks the org's SSO policy on the session once per request. Authorization is owned by the scope owner, never by a shared service: `orgPermissionService` (Organizations), `projectPermissionService` (Projects) for checks every project type shares, and each product's own service for its checks (`secretsPermissionService`, `pamPermissionService`, `accessBundlePermissionService`, `applicationPermissionService`, `signerPermissionService`, `kmsPermissionService`). They return permission objects (`permission.assert({ action, subject, fields })`) built from what Access Control says the actor holds; see `backend/src/domains/platform/access-control/AGENTS.md` before changing how one is built, and `backend/AGENTS.md` for the details. Frontend permission hooks/HOCs are in `frontend/AGENTS.md`. Note: `API_KEY` and `SERVICE_TOKEN` auth modes are deprecated; do not use them in new code.

### Org-Scoped Products

PAM is a product over one implicit project per organization, not projects a user creates. Its URLs are `/organizations/$orgId/pam/…` with no `$projectId`, the frontend resolves the project from the org (`useImplicitProjectId`), the backend bootstraps it lazily and blocks generic create and delete, its roles are admin or member only, and it has its own metered identities dimension (`pam_identities`). See `backend/src/ee/services/pam/AGENTS.md`.

Agent Vault is a normal project type that users create, like Secrets Management, at `/organizations/$orgId/projects/agent-vault/$projectId/…`. It shares PAM's admin-or-member roles, so a `ProjectType.PAM` arm for roles usually needs an Agent Vault arm beside it. It bills per brokered request (`agent_vault_brokered_requests`), not per identity; its access rule and usage live in `backend/src/domains/agent-vault/agent-vault/`. See `backend/src/ee/services/agent-vault/AGENTS.md`.

### Single-Project Products

Secret Scanning has one active project per organization (the newest). Like Certificate Manager, its URLs are `/organizations/$orgId/secret-scanning/…` with no `$projectId`; legacy orgs can still hold several projects, so the frontend pins the one being viewed (see `frontend/AGENTS.md`). New orgs and sub-orgs get it at creation (`bootstrapSecretScanningProject`), older orgs lazily from `GET /api/v2/secret-scanning/project`, and `projectId` is optional on its API (`inject-secret-scanning-project-id`). Do not add a project picker or a way to create more Secret Scanning projects.

### Instance Config

The `super_admin` row (instance settings, Slack, Teams and GitHub app credentials, env overrides) belongs to Instance
Config Core: take `instanceConfigService: TInstanceConfigService` and read it through `getSettings()`, `getLoginPolicy()`, `getSignUpPolicy()`,
`isInstanceAdminIdentity()` and the credential getters; change it through `updateConfig()` and the other intent
methods. Never query `super_admin` or decrypt its columns elsewhere; its cached value is shared with pods of the
previous release. The env values an instance admin can override (`EnvOverrides.KEYS` in Instance Config Core) are not
in `lib/config/env.ts` and never go back into `envSchema`: read them from `getOverridableEnv()` per use, never at boot,
and destructure only the keys you need, because that object holds plaintext secrets. See `backend/src/domains/platform/instance-config-core/AGENTS.md`.

### Cloud Blocklist

Infisical Cloud refuses blocked orgs and users with a 403 `OrganizationBlocked` or `AccountBlocked` whose message
the frontend shows (`frontend/src/helpers/blocklist.ts`). The list lives on the License Server; every pod holds it in memory
through `backend/src/domains/platform/blocklist/` (refreshed every 5 minutes, last list kept on failure; a pod whose boot load failed retries every 30 seconds
until one succeeds and enforces nothing until then). The check is `blocklistService.findBlock` in
`server/plugins/auth/inject-actor-context.ts`, so a route that skips the auth plugin (`/api/v3/auth/*`, token refresh,
identity login) is not covered: a blocked user can still sign in, but every call after that is refused. Match blocks
there, not in services. The exceptions are code that acts for a user whose own request never reaches the plugin, which
repeats the match with that user and their org: Slack approval buttons (`approvalSlackDecisionService`) and app tokens
at an Agent Vault MCP gateway (`verifyResourceAccessToken`, where the plugin only sees the gateway). A route a member of a blocked org needs to leave it (load the
account, list orgs, switch, log out) sets `skipOrgBlocklistCheck`, which skips only the org match.

### Service Factory + Manual DI (Backend)

No IoC container. Every service is a factory function with explicit dependencies, wired in `backend/src/server/routes/index.ts`; see `backend/AGENTS.md`.

### Workflow Integrations (Slack and Teams)

Slack and Microsoft Teams app installs and posting to their channels belong to the Workflow Integrations domain
(`backend/src/domains/platform/workflow-integrations/`). A product that posts keeps its own "which event, which
channels" settings keyed by an integration id, renders the message itself, and calls
`chatDeliveryService.post({ orgId, integrationId, message: ChatMessage.slack(...), channelIds })`; it checks a stored id
with `workflowIntegrationService.findInOrg`. Never read `workflow_integrations`, `slack_integrations` or
`microsoft_teams_integrations`, or decrypt a bot token, outside the domain. Slack DMs, ephemeral replies and modals go
through `chatDeliveryService` too, and Slack's button clicks arrive at the domain's `POST /slack/interactions`, which
checks Slack's signature and hands the body to the one handler registered with `slackInteractionService.registerHandler`
(Approvals). See its `AGENTS.md`.

### Alerting

All user-facing "notify me when X happens" features share one domain, Alerting (`backend/src/domains/platform/alerting/`). It owns the alert CRUD, the channel stack (email, Slack, Microsoft Teams, webhook, PagerDuty, incident.io), recipients, dedup, history, dispatch and the alert tables, which nothing outside it reads or writes. To alert on a new resource, implement a `TResourceAlertProvider` next to the code that owns the resource and register it with `alerting.registerProvider` before `alerting.start()`, which seals the registry. Do not stand up a per-domain alert service, channel table, or notification cron: users manage every alert in one place, with the same channels, dedup and history. See `backend/AGENTS.md` for the provider rules.

**If you touch a code path that deletes or detaches an alertable resource, it must reap that resource's alerts.** `alerts.resourceId` has no foreign key, so nothing cascades and the alert is left dangling. Inside the delete transaction, call `alertLifecycleService.within(sealKnexTransaction(tx)).deleteAlertsForDeletedResource` when the row is gone (unscoped, reaps across every org) and `deleteAlertsForResource` when the resource only left a scope. See the alerting rules in `backend/AGENTS.md`.

### Approvals

Every "someone has to approve this first" feature runs on one domain, Approvals
(`backend/src/domains/platform/approvals/`): policies, requests, steps, grants, break-glass, auto-approval and
delegated approval. Read its [`AGENTS.md`](backend/src/domains/platform/approvals/AGENTS.md) before changing it or
adding a type. Types today: PAM access, certificate requests, certificate revocation, certificate deletion, code
signing, secret access and secret change.

- A type plugs in through **one** extension point: a `TApprovalType` built with its own dependencies and registered
  with `approvals.registerType` in `server/routes/index.ts`. Its schemas in
  `server/routes/v1/approval-policy-router-config.ts` give it the generic `/v1/approval-policies/<type>/...` endpoints
  (policy CRUD, requests, approve, reject, grant revocation). **Don't build a per-product approval service, request
  table or review endpoint.**
- Secret access (`ee/services/access-approval-*`) and secret change (`ee/services/secret-change-policy/`,
  `ee/services/secret-change-request/`) run on it too and don't read the legacy `access_approval_*` /
  `secret_approval_*` tables anymore. The one exception is `secret_approval_requests_secrets_v2` (and its tags table),
  which still stores a change request's commits. Secret change policies exist only on V3 projects, so older projects
  have no secret approval path.
- A secret change policy with `enforceOnSecretImports` refuses same-project imports that read their source directly
  in the folders it governs: `createImport` and a repoint in `updateImport` get a 400, and a folder rename that would
  carry such an import in from outside the policy is refused for everyone, bypassed identities included
  (`findDirectImportEnteringEnforcedPath`). Existing direct imports are never converted, only listed after the policy
  saves (`listSecretApprovalPolicyImports` with `isReplication: false`) so an admin can recreate them.
- A product-facing service on top (PAM's `pam-access-request-service.ts`) is for product vocabulary only: resolving
  the resource a request names, notifications and read models. Rules about what's *allowed* go in the type, or the
  product's API and the shared API stop agreeing.
- Code outside the domain closes requests only through its methods (`cancelRequest`, `reapScope`, `reapSubject`,
  `expireOverdueRequests`), never by updating `approval_requests`, or the request's Slack message keeps showing it as
  pending.

**Slack DMs.** Approver DMs live in the domain (`ce/services/slack-direct-messages/`, `slack-decisions/`) and reach
Slack only through Workflow Integrations, which checks each click's signature before `approvalSlackDecisionService`
sees it. A type opts in by returning `slackDirectMessage` from `buildNotification` and implementing
`allowsSlackDecisions`, which every click re-checks. It also needs a `messageResolver` on its alert provider, or its
DMs keep showing the request as pending after it closes. A click acts as the approver the DM went to, so the decision
service refuses anyone without an accepted, active org membership (same bar as signing in); keep that check in any
other way to decide from outside a session.

**After approval.** `postApprovalRoutine` must never throw. It runs after the approval committed (`approveRequest`
for the completing approval, `createRequest` for an auto-approved request), so a throw can't undo anything and just
fails the approver's or requester's call. When the approved action fails, audit it and call the `reportFailure`
callback the hook receives (code outside a hook, such as the external-CA issuance job, calls
`approvalLifecycleService.notifyApprovedActionFailed`); either tells the requester and approvers why
(`ApprovalNotificationEvent.ApprovedActionFailed`), skipping approvers the type's `filterActiveApprovers` drops; the
wording comes from `buildNotification`. Certificate revocation (`certificateService.revokeApprovedCertificate`) is the
reference. Certificate issuance and renewal (`cert-request-policy-factory.ts`) notify through it too; their
`filterActiveApprovers` keeps approvers still in the request's Application in any role (or, with no Application,
users still in Certificate Management plus every approver group, whose membership is never checked), but approve and
reject don't recheck that yet. Read `backend/src/services/certificate-request/AGENTS.md` before changing how an
issuance or renewal failure is recorded or reported.

**Auto-approval.** Rules live on the policy and are evaluated once in `createRequest`, outside any transaction,
failing closed, by the domain's `autoApprovalService` (outside code uses `approvals.autoApprovalService` and the types
and schemas `ce/module` exports).

- A new external check is a provider in `ce/clients/<name>/` added to `AUTO_APPROVAL_PROVIDER_REGISTRY`
  (`ce/clients/auto-approval-providers.ts`), keyed by its App Connection, never per-product code.
- Secrets management only gets what `SECRETS_MANAGEMENT_AUTO_APPROVAL_AVAILABILITY` (`ce/models/auto-approval-types.ts`)
  lists by hand, so decide for every new provider or condition. Secret change policies validate `autoApproval` on
  create and update with `autoApprovalService.validateConfig` and that constant, and their rule builder reads
  `GET /api/v1/approval-policies/secret-change/auto-approval/{catalog,options}` (project scope only; the handlers in
  `approval-policy-router-config.ts` go through the secret change policy service, which checks SecretApproval
  permissions and passes the same constant to `getCatalog` and `listOptions`).
- Those three also take the policy's `policyType`, and a condition whose `TAutoApprovalConstraint.policyTypes` leaves
  it out is never offered or saved. PAM passes no availability, so use `policyTypes` for a condition only one product
  should offer (the Jira ticket's "created before / after the secret change" checks, which read
  `ctx.changeRequestedAt`).
- A resource gates rules per request with `allowsAutoApproval`. A policy may have rules and no approvers (no steps):
  then a request no rule approves is refused at submission, and only break-glass gets past it.
- The engine adds a reuse check (`not-used-before`) to every input, answered from the evidence of the policy's
  approved requests and claimed under an advisory lock in the auto-approve transaction. Evidence holds data fetched
  from the external service, so responses return only the outcome (`autoApproval`), never `autoApprovalEvidence`.

**Auto-approving secret change requests.** Rules run only when the opener asks, never in the secret write endpoints,
which can't wait on an external call: `POST /api/v1/secret-approval-requests/:id/auto-approval` with the form fields
(a Jira ticket), or none when no rule reads a form field.

- Each request is checked once, like PAM: `$findAutoApprovalBlocker` refuses one that already has
  `autoApprovalEvidence`, and a call refused before `evaluate` (a bad or missing field) doesn't count. It also refuses
  requests a machine identity opened (the requester and Jira assignee checks only know users) and any request with a
  rejection, so a rule never overrides a rejection.
- `canSubmitAutoApproval` and `policy.isAutoApprovalInputRequired` on `GET /api/v1/secret-approval-requests/:id` tell
  the opener's UI whether to offer the check and whether it needs a field.
- Which rules and conditions passed (`autoApproval` on that GET) goes only to the request's approvers and project
  admins, opener included if they're one, with the AI's reasoning hidden as in PAM. Anyone else gets `autoApproval`
  with only `approvedAt` (empty `rules` and `inputs`) once a rule approved it, and the submit response gets only
  `autoApprovedAt`.
- An approval sets `autoApprovedAt` and leaves the request `open`: `mergeSecretApprovalRequest` then needs no
  reviews, but a user still merges it. A rejecting review clears `autoApprovedAt`
  (`approvalRevisableReviewService.review`).
- These requests never reach `approved`, so their reuse check is `approvalRevisableReviewService.isAutoApprovalRecordUsed`,
  and `recordAutoApproval` claims records under the same linked-record lock as PAM (`linkedRecordLockKey`).

**AI and device posture conditions.** An `ai` condition has the org's AI model judge the request against the admin's
prompt. It runs last, only when the rest of its rule passed and no earlier rule approved, and anything but a clean
approval falls through to the approvers (see AI Features below). A `device-posture` condition has no settings: it
checks the requester's device against the resource's own device posture policy (for PAM, the account template's).
Only a resource with `supportsDevicePosture` can hold one; it supplies the device and policy through
`getAutoApprovalDevice`, and the engine fails closed without one.

**Delegated approval (ServiceNow).** A policy can hand its requests to an external approval system. The domain owns
`delegated_approval_policies` and `delegated_approval_requests`, and its `AGENTS.md` covers dispatch, the callback and
reading the decision back.

- Only secret access policies opt in today, with `delegatedApproval: { type, connectionId }` on create and update
  (`ee/services/access-approval-policy/access-approval-policy-service.ts`). `assertPolicyTypeSupportsDelegatedApproval`
  refuses other types, and secret change policies return it as a 400 rather than dropping the field.
- A delegated policy has no Infisical approvers, no break glass (soft enforcement or bypassers) and no self approval,
  and can't be updated while it has pending requests. Keep those rules in `assertDelegatedApprovalPolicyConstraints`
  when another type opts in.
- Dispatch goes through the event outbox (see `backend/AGENTS.md`): `delegatedApprovalService.createRequest` emits
  `delegated-approval.request.dispatch-requested` in the caller's transaction. Never enqueue it after commit.
- With no Infisical approvers, `POST /api/v1/access-approvals/requests/:requestId/cancel-delegated-dispatch` is the
  only way to close one from Infisical (the requester or anyone who can edit the policy), and it's also how a policy
  blocked by pending requests gets freed. A `failed_dispatch` request is resent with
  `POST /api/v1/access-approvals/requests/:requestId/retry-delegated-dispatch`; the access approval request service
  checks who may retry.
- A new delegated policy type adds an arm to `TDelegatedApprovalDispatchDetails`, `buildDelegatedDispatchDetails` and
  `prepareGrant` / `afterGrantIssued` hooks on its `TApprovalType`, and a decision notifier in
  `buildDelegatedApprovalLegacyPorts` (`services/approval-policy/delegated-approval-legacy-ports.ts`), never a branch
  in a provider.

### AI Features

One model per organization (an Anthropic connection plus a model ID on `organizations`, set under Organization
Settings > General) serves every AI feature, through `backend/src/services/ai/`. An app connection becomes usable
as AI context by adding read-only tools to `APP_CONNECTION_AI_TOOLS` (`domains/platform/app-connections/ce/clients/app-connection-ai-tools.ts`);
Jira and Linear have them. Requester text and tool results are untrusted: they stay out of the system prompt, and the
model is asked to answer through `submit_decision` (`tool_choice` stays `auto`, since thinking models reject a
forced tool), and a reply without it does not approve.
A feature that needs one structured answer (the audit log search in `audit-log-ai-filter-service.ts`) calls
`aiService.generateStructuredOutput` with a zod schema instead of calling Anthropic itself. Keep its system prompt
static, since it is cached, and put the request's own details in the prompt through `toUntrustedJson`.

### Object Storage

New product files go to S3 through `backend/src/services/object-storage/`, not a product's own S3 client (PAM
recordings predate it and haven't moved). A product
registers a namespace (record-first path like `sessions/{sessionId}/logs/{file}`, checked for naming collisions at
boot) and the layer builds org-first keys, signs links, and applies the retention tag and, for default storage on Infisical Cloud, a daily upload cap. Storage is
`default` (the instance's bucket, `OBJECT_STORAGE_S3_*`) or `external` (the customer's, through an AWS connection);
use those two words everywhere.

### API Layer (Frontend)

React Query + Axios with query key factories per domain. Each API domain in `frontend/src/hooks/api/` has `queries.tsx`, `mutations.tsx`, and `types.tsx` — see `frontend/AGENTS.md` for conventions.

## Keeping AGENTS.md Up to Date

When a change adds a service, a pattern, or a rule other code must follow, update the AGENTS.md that owns it in the same PR. This file and the package files are loaded into every session, so every line costs context; add what prevents a mistake, not everything you learned.

**Where it goes:**

| Content | Home |
|---|---|
| Rules that span packages | this file |
| Rules that code anywhere in a package must follow | `backend/AGENTS.md`, `frontend/AGENTS.md` |
| How a module works inside, for someone editing it | an `AGENTS.md` next to the code (e.g. `backend/src/services/<module>/AGENTS.md`), plus a one-line "read X before touching Y" pointer in the package file |
| Why one piece of code is written the way it is | a code comment |
| What must not regress | a test |

Nested files are not loaded automatically; an agent reaches them only through those pointers, so never add one without its pointer.

**The test for a line:** would an agent working outside this module get something wrong without it? If not, it belongs in the module's own file, a comment, or nowhere.

**Write:**
- Rules as imperatives, with the reason in the same sentence when it isn't obvious. The reason is what stops a later "simplification" from breaking the rule, so don't cut it to save space.
- The names of the functions, constants and files involved, so the rule can be found in code.
- Commands that can be copied and run as written.

**Don't write:**
- Line numbers, file counts, or "currently N of X"; they go stale silently.
- Change history or incident narration ("this used to...", "after the outage...").
- What the code already says, or a walkthrough of a module's internals in a package file.
- A second copy of a rule; link the existing one.
- Generic advice that holds for any codebase.

When a section in a package file grows past about 30 lines of internals, move them to a nested `AGENTS.md` and keep only the rules other code must follow plus the pointer. Before deleting a section, check a code comment or test actually covers it.

## Wiring a New Full-Stack Feature

1. **Backend**: Create service module, migration, wire DI, add routes — see checklist in `backend/AGENTS.md`
2. **Frontend**: Add API hooks in `src/hooks/api/<domain>/`, create page/view, wire route — see `frontend/AGENTS.md` for routing and component patterns
3. Check the backend work against [`backend/CODE_QUALITY.md`](backend/CODE_QUALITY.md)
4. Add an upgrade impact fragment if self-hosted operators are affected (see Self-Hosted Upgrade Impact)
5. Run `make reviewable-api` and `make reviewable-ui` before submitting

## Backend Development

**Read the [Backend Code Quality Guide](backend/CODE_QUALITY.md) for any change under `backend/`, and check your work against it before reporting the task done.** Features, refactors, bug fixes, and reviews all count.

It is a short, deliberately non-exhaustive floor: error messages users can understand (and no pointless 500s), validation on every API input, correct pagination when calling third-party APIs, no deadlock conditions on a small connection pool, REST-aligned API interfaces, and audit log events an admin can actually read.

Treat that list as a summary of the guide's current contents, not as a condition for reading it. A change that does not look like any of those topics still gets checked, because the guide grows and because the items apply in places they are not obviously about (a bug fix that adds a query inside an existing transaction, a refactor that moves a third-party list call).

Some of it needs judgment rather than a mechanical check. The deadlock rules cannot be caught by testing one request at a time. And a design that breaks REST should be raised with the author, with the conforming alternative proposed, rather than implemented silently or quietly "fixed" (some deviations are deliberate).

## Documentation

**Use the `docs-style` skill for any work under `docs/`** (`.agents/skills/docs-style/`). It carries the procedure for the [Documentation Style Guide](docs/STYLE_GUIDE.md), including the sentence-level review pass Vale cannot check.

If the user wrote or edited the docs prose themselves, don't just accept it. Tell them the `docs-style` skill can run the review pass over their changes, and offer to run it.

The style guide covers writing for users (not implementers), Mintlify component usage, cross-referencing, page structure, the sentence-level writing rules in section 5, and the bolding and UI conventions in section 11.

Run `make lint-docs-branch` after any change under `docs/` (or `make lint-docs` for the whole site; the `Check docs style` CI check runs the branch variant). It runs [Vale](https://vale.sh) over the docs and enforces the mechanical half of the style guide. A clean run is not a substitute for reading the guide: the judgment calls it cannot check are the ones that matter most. Vale cannot see prose indented inside Mintlify components, so a clean run is not evidence that nested content was checked, and `Infisical.EmDashes` reports at warning level, so its findings never change the exit code.

## UI Development

When building v3 frontend UI, follow [DESIGN.md](DESIGN.md) for the v3 design system: colors, typography, components, and voice. v4 pages under `frontend/src/pages/v4/` use Cipher instead (see [v4 app](frontend/AGENTS.md#v4-app-srcpagesv4)).

Before deprecating or removing a shared frontend component, follow the component lifecycle rules in [`frontend/AGENTS.md`](frontend/AGENTS.md).

Pickers for entities a user may need to create first (app connections, gateways, and similar) must offer an inline "Create new X" row, gated on the create permission, so the user never has to leave the flow. On v3 pages, build them with the v3 `Combobox` and its `creation` prop, which renders that row. For app connections, use `creation.mode = "dialog"` and have `renderForm` render `AppConnectionForm` with the app preset, selecting the new connection and calling `complete` in its `onComplete`, and route `onDismiss` and the form's cancel through `useDiscardChangesGuard` (see `components/app-connections/useConnectionCreation.tsx`). A federated connection (`isFederatedAppConnection`) is the exception: keep the dialog open on it with `isNewConnection`, and select it and call `complete` only after it verifies. The provider can trust it only once it exists, its setup values are shown there, and selecting it earlier starts lookups (such as GCP project discovery) that fail and are not refetched.

## Issue and PR Guidelines

- Never create a GitHub issue.
- When creating a pull request, use and fully complete the repository's
  `.github/pull_request_template.md` template.

## Workflow Guardrails

- Do not reformat existing code as incidental cleanup. Preserve the repository's current formatting unless a review agent, CI check, or user explicitly asks for a formatting change.
- Never push changes to `default-features.ts` (the License free tier) or local UI fixtures to a remote branch. Those edits are local-only support for review and test passes; keep them out of commits and pull requests.
- When resolving merge conflicts, optimize for a correct, minimal, strategically unblocking resolution. Do not let a slow or stalled local check block the push when the corresponding frontend or backend CI checks on GitHub can validate the branch; push the resolved code and use CI to complete the expensive verification.
