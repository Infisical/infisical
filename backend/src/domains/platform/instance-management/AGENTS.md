# Instance Management domain

The instance admin plane: what the admin console (`/api/v1/admin/*`) does to the instance, never something a product
or another domain calls. It stores nothing of its own. Each rule lives with the domain that owns the data (Instance
Config Core, User Accounts, Machine Identities, Organizations, KMS Core, License), and Instance Management composes
them into the console's use cases. It is built last in `createDomains`, so it may depend on any of them. Something
another domain needs goes to the owner, not here.

- **No domain imports it.** Lint (`.oxlintrc.json`) refuses `@app/domains/platform/instance-management/**` anywhere
  under `src/domains` except `domains.ts`. It never imports another domain's `ee/`: what it needs from one is a port in
  `services/dependencies.ts` (`TInstanceEmailDomains`, over Organizations EE's `emailDomainService`), filled where the
  router is mounted.
- **A service here means a rule or an orchestration.** A route that only reads or writes one owner calls that owner's
  service (`instanceConfigService.getIntegrationCredentials`, `kmsRootKeyService.listEncryptionStrategies`, the email
  domain port); never add a class that only forwards. A route that combines owners, or checks something before the
  write, gets a service here.
- **No `server.services` entries.** Its routers get its services as register arguments from
  `server/routes/v1/index.ts`, mounted under `/admin` beside the legacy `admin-router.ts`.
- **Every service assumes an instance admin.** No service checks the actor: each route's `onRequest` is
  `verifyInstanceAdmin(authModes)` (`server/plugins/auth/superAdmin.ts`), which authenticates and then asks Instance
  Config Core's `InstanceAdminAccess`. Add a route without it and the route is open to every signed-in user.
- **The contract is frozen.** URLs, status codes, messages and error names (`SUPER_ADMIN_AUTH_METHOD_LOCKOUT`,
  `SUPER_ADMIN_INVALID_SETUP_TOKEN`, `InviteUser`, the `InstanceSetupErrorName` values) are matched by the frontend,
  the CLI's `bootstrap` command and the blackbox suite. The `invalidate-cache` queue and job names and the
  `invalidating-cache` Redis key are shared with pods of the previous release; never rename them.
- **Settings (`instanceSettingsService`):** `GET /admin/config` is read signed out by the login and setup pages, so
  `InstanceConfigAudience` decides what an anonymous caller, a signed-in user and an instance admin each see; add a
  field to the narrowest audience that needs it, never straight to the route. The service gathers the stored settings,
  the env values fixed at boot (`config.runtime`) and the license; the newest release comes from the legacy update
  check, passed in by the route. `PATCH /admin/config` goes through `instanceConfigService.updateConfig`. Before
  disabling login methods it reads the acting admin's sign-in methods (User Accounts'
  `federatedAccountService.findSignInMethods`, which answers in `LoginMethod`s) so `LoginPolicy.assertKeepsAccess` can refuse a change that would lock
  them out, and after saving Teams credentials it asks Workflow Integrations to rebuild the Teams bot. The response
  schema (`router/instance-config-schema.ts`) is the allowlist of what the console may see.
- **Identities (`instanceIdentityService`), cache (`cacheInvalidationService`):** thin use cases over Machine
  Identities and the keystore. Which identities are instance admins comes from
  `instanceConfigService.findInstanceAdminIdentityIds`, never from reading `adminIdentityIds`, which compares ids
  without case. The cached secrets are cleared by their owner (`secretsCacheService.clearAll` in the Secrets domain);
  a new cache type calls its owner the same way, and no key pattern of another domain is written here.
  `InstanceManagementModule.start()` registers the cache worker;
  call it once, from `server/routes/index.ts`.
- **Email domains (`router/email-domain-router.ts`):** no service. The rules (root orgs only, an SSO method on the
  instance's plan) live in Organizations EE's `...AsInstanceAdmin` methods; add a new one there.
- **Setup (`instanceSetupService`):** the setup page (`POST /admin/signup`) and `POST /admin/bootstrap` are one flow
  described by an `InstanceSetupPlan` (`forConsole` / `forBootstrap`): the plan says what differs (setup token, breach
  check, admin identity, session). The service exposes the steps (`prepare`, `within(tx).createFirstAdmin`,
  `within(tx).complete`, `finish`); the transaction belongs to the legacy orchestrator because creating the first
  organization is still legacy code. Never branch on which route called: add the difference to the plan. That one
  transaction carries writes of Instance Config Core, User Accounts, Machine Identities and Organizations (see
  "Instance setup shares one transaction" in `src/domains/AGENTS.md`).
- **Organizations (`instanceOrganizationService`):** `joinOrganization` runs here end to end and opens no transaction:
  `orgUserMembershipService.addUserMember` checks for an existing membership and adds the new one in Organizations'
  own, so this domain takes no `db`. Creating an organization is split like setup: `authorizeCreate` (cloud refusal,
  `AdminOrganizationInvite`, the instance's seat cap through Organizations' `InviteSeats.assertNotFull`),
  `within(tx).inviteAdmins`, and `finishCreate` after the commit (seat sync, mails).
- **Operations (`router/operations-router.ts`):** the offline usage report (a port over the legacy service, filled at
  mount like the invitation resend and the update check, because those are built after `createDomains`) and
  `scheduledJobService.runNow`, which refuses unless `ALLOW_CRON_JOB_TRIGGER` is set.
- **Root key (`router/encryption-router.ts`):** the `/encryption/root-key/*` routes call KMS Core's
  `kmsRootKeyService` directly.
- **Encryption strategy (`instanceEncryptionService`):** the plan check and the "configured and not already in use"
  rule in front of KMS Core's `kmsRootKeyService.updateEncryptionStrategy`.
- **Legacy orchestrators (`src/services/instance-management/`):** `instance-setup-service.ts`,
  `instance-organization-service.ts` (list, create, remove member) and `instance-user-service.ts` (delete users). Each
  exists only to hold a transaction around legacy code (`orgService.createOrganization`, `deleteOrgMembershipsFn`,
  `deleteUsersInTransaction`) and holds no rule of its own beyond the member-removal checks, which move here with
  `deleteOrgMembershipsFn`. The organization list is a declared legacy read (`orgDAL.findOrganizationsByFilter`): one
  query across orgs, memberships and users that no single owner can answer yet. Move a flow into the domain when the
  legacy code it wraps gets an owner; do not add new flows there.
- **Tests:** services run on the owners' in-memory builders (`buildUserAccounts`, `buildOrganizations`, ...). The
  contract is pinned by the Go blackbox suite: from `tests/`, run
  `go test ./suitesisolated/admin/... ./suitesisolated/licensing/offline/... -count=1 -p 1`.
