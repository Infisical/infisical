# Instance Management domain

The admin console (`/api/v1/admin/*`). It stores nothing: each rule lives with the domain that owns the data, and this
domain composes them into the console's use cases. It's built last in `createDomains`, so it can depend on any domain.
If another domain needs something, put it in the owner, not here.

## Rules

- **No domain imports it.** Lint (`.oxlintrc.json`) refuses `@app/domains/platform/instance-management/**` under
  `src/domains`, except in `domains.ts`. It never imports another domain's `ee/` or Org Management either: declare a
  port. One a service calls goes in `services/dependencies.ts` and is filled in `domains.ts` (`TOrganizationMails`,
  which Org Management's `invitationMailService` implements). One only a router calls goes in `router/types.ts` and is
  filled where the router is mounted (`TInstanceEmailDomains`).
- **A service here is a rule or an orchestration.** A route that only reads or writes one owner calls that owner's
  service directly (`instanceConfigService.getIntegrationCredentials`, `kmsRootKeyService.getRootKey`). Never add a
  class that only forwards.
- **Routers never read `server.services`.** They get their services as register arguments in
  `server/routes/v1/instance-management-routers.ts`, which mounts every admin route under `/admin`. A legacy service
  goes in as a port (`router/types.ts`) wrapped in a function, so it's read per call: the OpenAPI spec
  generator, which `npm run build` runs, registers routes before legacy services exist.
- **Services assume an instance admin.** None checks the actor. Every route's `onRequest` is
  `verifyInstanceAdmin(authModes)` (`server/plugins/auth/superAdmin.ts`). Leave it off and the route is open to every
  signed-in user.
- **The contract is frozen.** The frontend, the CLI's `bootstrap` command and the blackbox suite match on URLs, status
  codes, messages and error names (`SUPER_ADMIN_AUTH_METHOD_LOCKOUT`, `SUPER_ADMIN_INVALID_SETUP_TOKEN`, `InviteUser`,
  the `InstanceSetupErrorName` values). Older pods share the `invalidate-cache` queue and job names and the
  `invalidating-cache` Redis key, so never rename those.

## What lives where

- **Settings (`instanceSettingsService`).** The login and setup pages read `GET /admin/config` signed out, so
  `InstanceConfigAudience` decides what an anonymous caller, a signed-in user and an instance admin each see. Add a
  field to the narrowest audience that needs it, and to `router/instance-config-schema.ts`, which is the allowlist.
  `PATCH /admin/config` refuses a login method change that would lock the acting admin out
  (`loginPolicy.assertKeepsAccess`), returns the same view as the `GET`, and asks Workflow Integrations to rebuild the
  Teams bot after saving Teams credentials.
- **Identities (`instanceIdentityService`).** Ask `instanceConfigService.findInstanceAdminIdentityIds` which
  identities are instance admins. Don't read `adminIdentityIds` yourself: the ids compare without case.
- **Cache (`cacheInvalidationService`).** Each cache is cleared by its owner (`secretsCacheService.clearAll`). Add a
  new cache type the same way, and never write another domain's key pattern here. `InstanceManagementModule.start()`
  registers the worker and the update check's cron. Call it once, from `server/routes/index.ts`.
- **Email domains (`router/email-domain-router.ts`).** No service. The rules live in Organizations EE's
  `...AsInstanceAdmin` methods, so add new ones there.
- **Setup (`instanceSetupService`).** `POST /admin/signup` and `POST /admin/bootstrap` are one flow. An
  `InstanceSetupPlan` (`forConsole` / `forBootstrap`) says how the checks and the account differ: add a difference to
  its `CONSOLE` and `BOOTSTRAP` entries, never a branch on which route called. What each one ends with is a separate
  method: `complete` then `signAdminIn` for the setup page, `completeWithAdminIdentity` for bootstrap.
- **Organizations (`instanceOrganizationService`).** `joinOrganization` runs here end to end. Org create is split
  into `authorizeCreate`, `within(tx).inviteAdmins` and `finishCreate` (seat sync and mails, after the commit).
  `listOrganizations` returns counts and flags per org, never member or project rows: it pages root orgs through
  Organizations and asks Access Control, Projects and User Accounts about that page in a fixed number of queries. Keep
  it that way and put anything per member in `listOrganizationMembers`, which reads one org.
- **Operations (`router/operations-router.ts`).** The offline usage report and `scheduledJobService.runNow`, which
  needs `ALLOW_CRON_JOB_TRIGGER`. The usage report is a port filled at mount, because legacy code builds it after
  `createDomains`.
- **Update check (`updateCheckService`).** A daily cron, and a boot refresh of whatever isn't stored, read the latest
  platform and CLI releases from GitHub. Nothing in it throws, so an air-gapped instance still serves
  `GET /admin/config`. CLI releases are checked on Infisical Cloud too, the platform release never is. The Gateway
  routers read `getCliReleases` through their own port (`TCliReleaseReader`), filled in
  `server/routes/gateway-router-deps.ts`. Older pods share the cron name and both Redis keys, so never rename those.
- **Encryption (`router/encryption-router.ts`).** The `/encryption/root-key/*` routes call KMS Core's
  `kmsRootKeyService` directly. `instanceEncryptionService` only adds the plan check in front of
  `updateEncryptionStrategy`, which refuses a strategy that isn't configured or is already in use.

## Legacy orchestrators

`src/services/instance-management/` has `instance-setup-service.ts`, `instance-organization-service.ts` (create,
remove member) and `instance-user-service.ts` (delete users). Each one only holds a transaction around legacy code
(`orgService.createOrganization`, `deleteOrgMembershipsFn`, `deleteUsersInTransaction`). Their routes live in the
domain (`router/setup-router.ts`, `organization-router.ts`, `user-router.ts`) and reach them through the ports
`TInstanceSetupFlow`, `TInstanceOrganizationFlows` (which also carries legacy org delete) and `TInstanceUserDeletion`.
Rules stay in the domain: `authorizeMemberRemoval` decides a member removal before the legacy code runs. Setup and org create hand
that one `tx` to several domains, see "Instance setup shares one transaction" in `src/domains/AGENTS.md`. Move a flow
into the domain when the legacy code it wraps gets an owner, and don't add new flows there.

## Tests

Services run on the owners' in-memory builders (`buildUserAccounts`, `buildOrganizations`, ...). The Go blackbox suite
pins the contract. From `tests/`:

```
go test ./suitesisolated/admin/... ./suitesisolated/licensing/offline/... -count=1 -p 1
```
