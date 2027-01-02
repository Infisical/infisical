# PAM Backend — AGENTS.md

## Maintaining this file

This is a **high-level map** of the PAM backend, not a spec. Keep entries to concepts, where things
live, and non-obvious invariants an agent would otherwise get wrong. Do **not** document line-by-line
mechanics, function signatures, or field lists — the code is the source of truth for those, and an agent
can read the relevant file. When you add a feature, add at most a few lines here (or a row to the module
table) and let the code carry the detail.

## Module Layout

All PAM services live under `backend/src/ee/services/pam-*/`:

| Directory                          | Purpose                                                                                                                |
| ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `pam/`                             | Shared enums, permission adapters (`pam-permission.ts`), validators, policy registry (`pam-policies.ts`), and this file |
| `pam-folder/`                      | Folder CRUD + folder-level permission checks                                                                           |
| `pam-account/`                     | Account CRUD, credential encryption, gateway attachment, SSH CA, account-type config                                   |
| `pam-account-template/`            | Account templates (type + policies + settings)                                                                         |
| `pam-account-rotation/`            | Scheduled + on-demand SQL credential rotation                                                                          |
| `pam-session/` + `pam-web-access/` | Session lifecycle and WebSocket session handlers (Postgres/SSH/RDP)                                                    |
| `pam-session-recording/`           | Recording chunk storage/retrieval + storage providers                                                                  |
| `pam-session-activity/`            | Turns each newly stored recording chunk into events for log streams that opted into session activity                   |
| `pam-membership/`                  | Product + resource membership management                                                                               |
| `pam-project/`                     | PAM project bootstrap + resolver                                                                                       |
| `pam-access-request/`              | PAM's face on the shared approvals system: folder config, notifications, read models, approval resource               |
| `pam-device-posture/`              | Require Device Posture: device checks against EDR providers (SentinelOne), verification codes, enforcement            |
| `pam-discovery/`                   | Discovery sources → staged accounts for import                                                                         |

Routes: `backend/src/ee/routes/v1/pam-routers/`. DI wiring: `backend/src/server/routes/index.ts` (narrow
new deps with `Pick<>`).

## Permissions

Two tiers: **product membership** (`PamProductRole`: Admin/Member) + **resource membership** scoped to a
folder or account (`PamResourceRole`: Admin/Operator/Connector/Auditor; Operator is Connector plus
`ViewCredentials`, with no approval rights so credential approval can't be self-served). Every resource check and
read lives on `pamPermissionService` in the PAM domain (`getPamPermission`, `assertAccountAccess`,
`canAccessAccount`, `getResourceIdsWithActions`, `getLaunchAccessRemainingMs`, `getAccountPermissionRules`, and
`within(tx)` for a re-check that must see the caller's uncommitted membership change); never read PAM memberships
or evaluate PAM roles outside it. `pam/pam-permission.ts` keeps only positional adapters over it and
`verifyProductMembership`. PAM services take the request's actor context
(`actor: req.actor`); never rebuild one from flat actor fields, which drops a delegated token's scope
narrowing. Every list/mutation endpoint checks an **action**, not just
membership. There is **no org-admin fallback**: permission needs project-scoped membership. Instead, a user
(never a machine identity) holding the org Admin role (the role itself, checked with `hasRole`, not a
permission) can list every folder
(`includeNonMemberFolders`, which only the Accounts page sends, adds `callerAccess`) and join one explicitly
through `POST /pam/folders/:folderId/grant-admin-access`. That writes a real Admin membership, its own audit
event (`org-admin-accessed-pam-folder`, with the role it replaced) and notifies the folder's admins, so never
add an implicit fallback instead. A PAM product admin alone cannot join folders.

Gotchas:

- **Product membership is plain project membership, so PAM roles inherit the generic project role rules.**
  `PamProductRole.Admin`/`Member` are stored as the `admin`/`member` project membership roles, which means a
  product member would otherwise pick up the generic project Member ability — including identity CRUD.
  In a PAM project those slugs resolve to their own rule sets (`PamProjectRoles` in
  `domains/pam/pam/ce/models/pam-project-roles.ts`, which `domains.ts` hands to Projects) rather than the
  generic project Admin/Member abilities. A product
  member gets read-only visibility of members, groups and identities and nothing else, because
  everything they are entitled to comes from their folder/account memberships. Managing identities,
  users and groups is a product admin responsibility; without the split, a product member inherited
  identity create/edit and could attach an auth method to a product admin identity and log in with its
  PAM access. Anything that is not `admin` (including `custom`, which is also how additional privileges
  arrive) resolves to the member set, so a custom role cannot reintroduce project-level power in PAM.
  `getProjectPermissionByRoles` resolves the project type too, so the privilege-boundary comparison
  measures a product admin against the PAM rule sets and not the generic ones.
- **Audit logs** are served through the shared org audit-log endpoint but scoped by the PAM model
  (`PamAuditLogScopeService` in `domains/pam/pam/ee/`), not the generic project `AuditLogs` permission. Any new account- or
  folder-scoped event **must** put `accountId`/`folderId` in its `eventMetadata`, or it lands in the
  product-level bucket and is hidden from resource viewers.
- Gated accounts (`requiresApproval`) require `LaunchSessions` **and** a valid approval grant, enforced in
  both the session and web-access services.
- **Session launch and credential reveal (`pamAccountService.getCredentials`) are separately approved
  behind one switch.** The template's `requiresApproval` gates both; they share the same `PamAccess`
  policy and approvers, told apart by `accessType` on the request data and grant attributes.
  **A missing `accessType` means session**, so a grant predating credential access can never unlock a
  reveal — never treat it as a wildcard. Hence `checkGrant`/`getAccessStatusBatch` take an `accessType`,
  pending requests dedupe per (account, accessType), and `revokeGrantRow` skips session termination for a
  credential grant.
- PAM endpoints accept JWT + identity tokens, including CLI session launch (`POST /pam/sessions/access`)
  and raising access requests (`POST /pam/access-requests`); web access stays JWT-only, as does
  reviewing/revoking (identities are never approvers). MFA-gated accounts still reject machine actors,
  since no machine can satisfy an OTP. Gateway-facing endpoints use `AuthMode.GATEWAY_ACCESS_TOKEN`.
- **Actor columns come in pairs, and every lookup must filter the right one.** Sessions use
  `userId`/`identityId`, approval requests `requesterId`/`machineIdentityId`, grants
  `granteeUserId`/`granteeMachineIdentityId` — exactly one is set per row. `pam-access-request-service.ts`
  centralizes this in `actorRequestFilter` / `actorGrantFilter`; use them instead of hardcoding a column,
  or a machine identity silently reads another actor's rows (or none at all).

## PAM Project (consolidated + lazy)

Exactly one `ProjectType.PAM` project per org holds all folders, accounts, templates, and memberships
(`pam-project/`). New orgs get it eagerly; migrated orgs create it lazily on first PAM access. Bootstrap
seeds the org's current admins as project admins — required, because of the no-org-admin-fallback rule
above. The `injectPamProjectId` hook resolves it before any PAM handler runs.

## Account Types

Each type's full config (connection/credential schemas, icon, label, sanitized-credential allowlist) lives
in one `ACCOUNT_TYPE_CONFIGS` entry in `pam-account/pam-account-schemas.ts`. Forms are **schema-driven**:
the frontend renders create/edit forms from `GET /pam/accounts/types` metadata, so there are **no per-type
frontend components**. Adding a type is mostly a config entry + an icon; the gateway extension points are
`extractGatewayTarget` and `buildSessionGatewayConnectionDetails` in the same file. CockroachDB reuses the
Postgres implementation throughout and reaches the gateway as `postgres` (`resolveGatewayAccountType`, mirrored
by the CLI's capability check), so it needs no gateway upgrade.

**Auth methods** are a discriminated union on `credentials`. `forceWhen` (a UI hint, applied server-side
by `applyForcedFields` on create/update and mirrored by the form) pins fields an auth method leaves no
choice about; its condition may cross field groups (`credentials.authMethod` from a connection field).
TLS trust stays where it is for every other database account: the operator supplies `sslCertificate`,
and Infisical ships no CA material.

Postgres AWS IAM auth mints an RDS token backend-side (`generateRdsAuthToken`) and hands it to the
gateway as the password, so the gateway is unchanged and the role trust model matches every other AWS
integration (Infisical assumes it, External ID = org ID). The token lives 15 minutes while sessions run
longer, so the gateway caps its credential cache for postgres and re-fetches (`pam-proxy.go`).

**Adding an auth method to an existing type is a compatibility event.** Stored credentials (and API
callers) predating the discriminator carry none, which a `z.discriminatedUnion` rejects outright, so the
union goes through `withLegacyAuthMethod` and every path that reads the blob without re-parsing goes
through `normalizeCredentialAuthMethod`. The rotation cron validates the stored blob on every run, so
skipping this breaks rotation for every existing account of that type, not just edits.

Postgres AWS IAM auth is the reference implementation: the **gateway** mints the RDS token per connection
from its own AWS identity (`packages/pam/aws_rds_auth.go`), so no secret is stored, none crosses the wire,
and the 15-minute token lifetime never collides with session duration.

**Connection test** (`assertConnectionOk`) runs inside account `create`/`update` and **throws to block the write**
if the target can't be reached/authenticated. Per-type behaviour lives in `pam-account-connection-test.ts`:
`buildGatewayConnectionTest` resolves the gateway target + a `mode`-tagged request, and `CLOUD_CONNECTION_VALIDATORS`
handles the host-less cloud accounts (AWS/GCP/Azure) by minting credentials backend-side via the federation helpers.
Gateway-routed types run through one RPC — `testConnectionWithGateway` → the gateway's `/v1/test-connection` handler
(`packages/gateway-v2/test_connection_handler.go`), dispatched on `mode`: `sql` (postgres/mysql/mssql auth), `mongodb`,
`ldap` (Windows AD, against `dcAddress`), `kubernetes` (token), `ssh`, or `tcp` (reachability — the ceiling for
Windows RDP, SSH cert auth, MsSQL NTLM/Kerberos, and K8s gateway-auth). A null test result (gateway offline / missing
the connection-test protocol) skips rather than blocks.

Cloud types use one of two brokering models instead of a plain gateway TCP proxy: **gateway-less** mints
short-lived credentials in `access()` and returns them in session metadata; **gateway-injection**
(`GcpServiceAccount`, `AzureCli`) proxies the cloud REST API through the gateway and injects a backend-minted
short-lived token so no credential reaches the client. `AwsIam` (`requiresGateway: false`) is both: the console,
and any account without a gateway, is gateway-less and capped at one hour, because Infisical Cloud's `AssumeRole`
is role chaining. CLI sessions on an account with a gateway go through it instead, and the gateway re-signs each
request (SigV4) with STS credentials it re-fetches from `getSessionCredentials` before they expire, so the session
can outlive them. See `access()` / `getSessionCredentials` and the CLI `packages/pam/handlers/<provider>`.

**Snowflake is gateway-injection with no wire protocol**: the gateway answers the part of Snowflake's REST
API that drivers speak and runs each statement through its own client (CLI `packages/pam/handlers/snowflake/`),
so the client never holds a Snowflake token. The web explorer points `snowflake-sdk` at the relay port
instead of at Snowflake, which is why `OneShotOptions` carries `connectionDetails`. Two things the REST
shape costs that are easy to get wrong: a driver cancels on a second connection, so in-flight statements
live in a process-wide map keyed by the driver's request id rather than on the proxy; and the connection
test compares the login's `sessionInfo` against what was asked for, because Snowflake accepts a warehouse
or role the credential can't use and silently leaves it unset.

**ClickHouse is brokered over both its interfaces, HTTP (8123/8443) and the native TCP protocol
(9000/9440)**, and an account may carry either port or both. One local port serves both: the gateway
routes a connection by its first byte (CLI `packages/pam/handlers/clickhouse/`). Over HTTP the statement
is read as text, and only the first megabyte of a request body is inspected, so an account carrying a
command-blocking policy refuses a longer body rather than forward the remainder unread. Over native the
statement arrives in its own Query packet; a packet the gateway cannot parse ends the session rather than
being relayed uninspected. Two consequences worth knowing: **Web Access needs the HTTP port**, because the
browser client speaks HTTP and nothing translates for it (`webAccessUnavailableReason`), and a native port
may only be saved against a gateway advertising the `clickhouseNativeProtocol` capability. Databases stand
in for schemas, and the explorer grid is read-only for every table (`supportsRowEditing`):
`is_in_primary_key` is a sorting key, not a unique constraint.

## Approvals

**PAM approvals run on the Approvals domain** (`backend/src/domains/platform/approvals/`), which
owns the whole lifecycle. PAM's contribution is one `TApprovalType`
(`pam-access-request/pam-access-approval-resource.ts`), with its schemas under `approval-policy/pam-access/`.

`pam-access-request-service.ts` is the product-facing entry point, not a second implementation: it
resolves the account a CLI path names, delegates to the Approvals services, sends PAM's notifications,
and owns the access read models (`checkGrant`, `getAccessStatusBatch`, …). **A new PAM approval rule
belongs in the resource, never in that service**, or the CLI, the dashboard and the shared API stop
agreeing about what is allowed.

PAM is registered on the generic `/v1/approval-policies/pam-access/...` endpoints, which the dashboard
uses for approve, reject and grant revocation; the resource's `messages.audit` is what keeps those
routes emitting PAM's own audit events, so folder and account auditors still see them. `/v1/pam/access-requests`
keeps only what the generic API cannot express: the CLI's `folderName/accountName` create, the paginated
folder list, the approver queue and count, the approver roster, and the folder notification configs.

**Folder alerts are the `pam.folder` provider on the Alerting domain** (`pam-folder/pam-folder-alert-provider.ts`), fed by the resource's `messages.event`.
The older per-folder Slack configs (`pam_folder_notification_configs`) are legacy: they still post and can be
removed, never added or edited.

**Slack requests** (`pam-slack-request/`) act for a Slack member matched by verified email, outside any session, so
every entry point (command, picker, submit, Cancel, Request Again) re-checks active org membership, the blocklist, that
the click came from the Slack user the modal or card belongs to, and both slash command switches. Keep those checks
when adding another Slack action. Several orgs can use one Slack workspace: `/infisical pam` goes to the orgs where the
user is an active member and in PAM, and asks which one when there are several.

## Policies & Settings

**Policies** are governance controls on a template (MFA, reason, session duration, command-blocking),
registry-driven in `pam/pam-policies.ts` and stored in the template's `policies` jsonb. Server-enforced
policies apply before the session starts; gateway-enforced ones flow to the gateway via `policyRules`.
**Settings** (recording, password constraints, log masking) are a separate concept — they live in the
template's `settings` column, not `policies`. Both are edited on the template detail sheet's "General" tab.

**Max Access Duration caps the approved access window, not a session**: it resolves only with Require Approval
on (`resolveAccessControls`), `requests.assertCanCreate` rejects longer requests, and `outcome.prepare`
clamps every grant, break glass included, to the template's current max.

**Output masking and Max Rows Returned fail closed**: an older gateway would silently ignore the rules, so
`assertGatewayEnforcesResultPolicies` refuses the session unless the gateway advertises every capability
`resultPolicyGatewayOptions` requires (`outputMasking`; `columnMasking` for column rules and for any Snowflake or
MongoDB masking; `maxRowsReturned`). Column rules match a value's source column (Postgres table OID, Snowflake
`rowtype` table), not its name in the result, so an alias can't skip them. A new
gateway capability must also be added to the heartbeat body schema in
`domains/platform/gateway/ee/router/gateway-v2-router.ts`, which
strips unknown keys, so a capability missing there is never stored and every check on it fails.

**External recording storage** is the `aws-s3` backend for both AWS and S3-Compatible Storage connections
(`resolveS3RecordingAccess`), and `azure-blob` for Azure Blob Storage connections. Don't add a backend per S3 provider: the value is in each chunk's AAD and in the
backend list gateways read. Only a store that doesn't speak the S3 API gets its own backend (`azure-blob`), and
then it also needs a gateway capability (`recordingGatewayOptions`), an entry in `PAM_RECORDING_BACKEND_DETAILS`,
and its hosts in the CSP `connect-src` in `frontend/index.html`. Hosts beyond the built-in providers come from the server admin's
`allowedStorageHostnames`, which `serve-ui.ts` also adds to the CSP `connect-src`, since browsers fetch chunks directly.

**Break-glass** lets a requester self-approve their own pending request, and needs **both** gates open:
the account's template carries `allow-break-glass`, *and* the folder's approval policy names the actor in
`approval_policy_bypassers`. Neither alone is sufficient, and an empty bypasser list means **nobody** —
the shared service's default reads an empty list as everybody, which is the opposite rule, so PAM
overrides it from the resource (`features.breakGlass.isEligible`) rather than anyone re-deriving the predicate. The
resource settles it once and exposes it two ways: a predicate for the `canBreakGlass` affordance, and an
assertion that names the failing gate. `allow-break-glass` resolves to false without `requires-approval`, since there is
then no approval to skip. `enforcementLevel` is **not** part of this: the shared default treats `soft` as
the opt-in to bypass, but PAM's two gates are the whole rule, so the folder config never writes that
column and the resource never reads it (a PAM policy stays `hard`). Omitting `breakGlassUsers` entirely
leaves the stored list alone so a steps-only client can't switch break-glass off by accident. The grant records `isBreakGlass` +
`bypassReason`, and `PAM_ACCESS_POLICY_BYPASSED` must carry `accountId`/`folderId` or the event is hidden
from folder and account auditors (see the audit-log gotcha under Permissions).

**Auto-approval** also needs both gates: the template's `allow-auto-approval` (false without
`requires-approval`, like break-glass) and rules on the folder's approval policy, which PAM saves through the
folder's approval configuration. The rules belong to the shared approval module; PAM only implements
`features.autoApproval.allows`, the notification, and `PAM_ACCESS_REQUEST_AUTO_APPROVED`. A break-glass request skips
them, since it approves itself. A folder can have rules and no approvers; its requests are then granted by a
rule or refused at submission.

## Discovery

`pam-discovery/`: a **source** (a credential account + gateway) scans and stages **discovered accounts**
for import into a folder. Type registry is `DISCOVERY_TYPE_CONFIGS`; providers return
`{ validateConnection, scan }` and never touch the DB — the service owns encryption, staging, and
fingerprint dedupe. Discovery runs everything **through the gateway** (SSH-exec / port-sweep / WinRM RPCs),
so `ssh2` is never used on the backend and scans produce no session rows, recordings, or session audits.
Current types: Active Directory, Unix, PostgreSQL, and Microsoft SQL Server. `gatewayConnectionService.withProxy` rethrows a callback's
error as a `BadRequestError` with its message and the original on `error`, so a provider can read driver codes from `err.error`.

**Staleness (Windows).** After a completed scan, discovered accounts it no longer finds are reconciled:
never-imported ones are deleted, imported ones are flagged stale (reappearing self-heals). Only accounts in a
re-checked scope are touched, so an unreachable host can't mass-flag (same guardrail as dependency pruning). A
managed account's staleness is derived from its discovered row (not stored on the account) and is **purely
informational** — it is deliberately *not* an accessibility issue and gates nothing: rotation (scheduled and
on-demand), session launch, web access, and import all behave exactly as they do for a non-stale account. The
only surfaces are `isStale` on the account and the source's Stale Accounts tab (`GET
/pam/discovery-sources/:sourceId/stale-accounts`), so an admin can decide whether to delete it. Don't add a
staleness check to a code path; if the target is really gone, the operation's own failure is the signal.

**Scan caps.** On Cloud a scan stores new discovered accounts only up to `pamDiscoveredAccountsPerSourceLimit` and
keeps at most `pamDependenciesPerAccountLimit` dependencies per run-as account. Rows already stored always refresh. A
scan over a cap still completes and records what it skipped in the run's `skippedAccountCount` and `skippedDependencyCount`, apart from its machine errors.

## Credential Rotation

`pam-account-rotation/`: scheduled + on-demand SQL password rotation (Postgres/MySQL/MSSQL). Rotation
config lives on the template; `rotationAccountId` (self or delegated) is per-account. Per-dialect SQL facts
are reused from `domains/platform/app-connections/ce/clients/shared-sql`, and rotation is brokered through the gateway.

## Sessions

`pam-session/` + `pam-web-access/`. Sessions reference accounts via nullable `accountId` (history survives
account deletion). Duration is capped at the template max, the approval grant's expiry and the end of a
temporary folder or account membership (`pamPermissionService.getLaunchAccessRemainingMs`), since nothing ends a session when a
membership lapses on its own; expiration is enforced by a delayed BullMQ job scheduled at session creation.

**Browser sessions run on the gateway when it can.** For an entry with `runsOnGateway` in `SESSION_HANDLERS`, a
gateway advertising `pamWebAccess` runs the data explorer or terminal in its sandboxed worker (CLI
`packages/pam/webaccess/`), and the platform only relays frames through `pam-gateway-session-handler.ts` over
`GatewayProxyProtocol.PamWebAccess`. The database and SSH drivers in `pam-web-access/` are only a fallback for a
gateway that doesn't advertise `pamWebAccess`, which is an older one or one that can't start its worker on its
machine, so never add a driver or a feature there: build it in the CLI. The
exception is SQL generation with the organization's AI model, which needs the platform's AI service and runs here for
both kinds of session (`pam-data-explorer-sql-generation.ts`): on a gateway-run session the relay answers
`generate-sql` itself and reads tables and columns from the gateway with `get-table-list` and
`get-columns-for-tables`, which it never relays from the browser. The browser message formats live in the CLI too;
change them there and in the web app together. Gate an account type
that gains `runsOnGateway` later on a new capability rather than `pamWebAccess`, since gateways already advertising
`pamWebAccess` refuse types their worker doesn't run.

**Nothing re-checks the actor mid-session**, so every path that takes access away has to close sessions
itself. `pam-session-access-fns.ts` holds the helpers: `terminatePamSessionsWithoutLaunchAccess` re-derives
`LaunchSessions` after a membership or role change, `terminatePamSessionsLosingGroupAccess` runs it for group
changes made outside PAM (group delete or sub-org unlink, and removal from a group, which every route including
SCIM and IdP sync leaves to the `group-exit-pam-session-cleanup` consumer after commit, so a session stays up until it
runs), and `terminatePamSessionsForUsers` drops everything a user holds when they leave the org (SCIM
deactivate/delete, org deactivate/remove). All run inside the caller's transaction (for a group removal, the
consumer's own) and hand back a callback
to fire after COMMIT — the row flip rolls back, the gateway signal does not.

**An orphaned session (null `accountId`) is scoped to product admin.** Every
resource-scoped predicate is false once the FK is nulled, so `PamProductRole.Admin` stands in on the
read/terminate paths (the DAL's `includeOrphaned`, `getSessionById`/`terminateSession`, recording
playback), as it does for scope-less audit-log rows. `getSessionCredentials` still refuses — no account
means no credentials to mint.

**Recordings are also read server-side.** `pam-session-activity/` decrypts each newly stored chunk and
maps its events with `PamSessionActivityEvent.fromRecording` (`domains/pam/pam/ee/models/`) for log streams with `filters.pamSessionActivity`, so
a change to the recording event format (database entries, terminal events, HTTP events) needs the
same change there as in the session viewer. Only a PAM product admin can create or change a stream
that receives session activity (`PamStreamActivityPolicyService.assertCanConfigure` in `domains/pam/pam/ee/services/`), since org-level stream access
would otherwise hand session content to people PAM never let view it.

**Never cut a recording short.** Recordings stored in Postgres count against the org's
`pamPostgresRecordingStorageGbPerOrgLimit`. `assertPostgresRecordingQuota` checks it only when a session starts
(CLI access and the web access ticket), before MFA, together with `pamActivePostgresRecordingSessionsPerOrgLimit`,
which bounds how many sessions can overshoot the quota at once. A running session's chunks are always accepted. The only
per-session limit is the `PAM_RECORDING_MAX_POSTGRES_BYTES_PER_SESSION` backstop, far above any real session. Reaching
it terminates the session and signals the gateway, so the session never continues unrecorded.

## Resource Caps

Cloud-only plan caps follow `backend/AGENTS.md` (Resource Limits) with `pam_*_limit` License Server keys. Per-org caps
count the whole org tree through `pamProjectIdsInOrgTree`. Where each one is checked:
- Folders, templates, discovery sources: their service `create`.
- Accounts per folder: `pam-account-service` create and folder moves, plus a whole-batch check in discovery import.
- Folder and account members: `addResourceMember`.
- Pending access requests: the approval resource's `requests.assertCanStayPending`, which skips break-glass.
- CLI sessions per actor, live Postgres-recording sessions and recording storage: session start, before MFA.
- Discovered accounts per source and dependencies per account: the scan job (see Discovery).

## Conventions

- **DAL**: reads use `db.replicaNode()`, writes hit primary, all methods take an optional `tx`.
- **Search**: filter both tiers — server-side via ormify's `$search` (ILIKE) and client-side on the
  immediate value for instant feedback. `PamSessionsPage` / `PamDiscoveryPage` are the references.

## Deferred Cleanup

Old tables/columns/code kept temporarily for rollback safety; target removal ~2026-08-01 via a follow-up
migration. Tracked items:

- **Legacy tables**: `pam_resources`, `pam_domains`, `pam_account_policies`,
  `pam_resource_rotation_rules`, `pam_resource_favorites`,
  `pam_project_recording_configs`, `pam_session_event_batches`.
  (`pam_account_dependencies` was **repurposed**, not dropped: it now backs dependency detection,
  keyed off `pam_accounts` / `pam_discovered_accounts` instead of the legacy `pam_resources`.)
- **`pam_accounts` columns**: `resourceId`, `domainId`, `policyId`, `requireMfa`, `internalMetadata`,
  `discoveryFingerprint`. (`lastRotatedAt`, `rotationStatus`, `encryptedLastRotationMessage` are **kept** —
  credential rotation reuses them.)
- **`pam_sessions` columns**: `resourceName`, `resourceId`, `selectedResourceId`, `encryptedAiInsights`,
  `aiInsightsStatus`, `aiInsightsError`, `encryptedLogsBlob`.
- **Stale Redis queue entries** in `queue-service.ts`: `pam-account-rotation`, `pam-session-ai-summary`,
  `pam-discovery-scan` (remove once all deployments have booted on the new code).

## Device posture

`pam-device-posture/` checks the user's device against the template's **Require Device Posture** policy, which the
folder's `device-posture` auto-approval conditions reuse. The device is identified by the hardware serial the CLI
reads. Every gated path (access request create in the approval resource, CLI `access`, web access tickets,
credential reveal) calls `enforceDevicePosture` with a `deviceVerificationId`, before MFA so a CLI retry can reuse its MFA session.
A verification is valid for 5 minutes, for one user, account and access type. A grant a device rule approved
carries `deviceSerialNumber` in its attributes, and enforcement then requires a verification for that serial.
The posture facts come from the provider, never from the client. Failures fail closed.
