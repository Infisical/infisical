# Organizations domain

What every request and every domain needs about orgs.

- **Org permission:** `orgPermissionService.getOrgPermission({ actor, orgId?, scope? })` returns an `OrgPermission`
  built from the actor's org roles and privileges (`OrgRoles`: built-in roles as defined in
  `models/permissions/org-permission-set.ts`, a custom role or privilege as its own rules). It refuses another org, a
  non-member and the wrong org level with the legacy messages. A delegated OAuth token keeps only what its scopes
  allow and holds no roles (`hasRole` is false). `getOrgPermissionByRoles` and `getGrantPermissions` build
  permissions from roles and from another member's grants, for privilege boundaries.
- **Actor context:** `actorContextService.forRequest({ principal, org } | { principal, orgId })` builds `req.actor` once per
  request (the org with its root's SSO policy, read through `OrganizationStore.findActorOrg`) and returns any SSO
  refusal for the auth plugin to turn into a 401; `forPrincipal` and `system` build one for queues, crons and
  consumers. An unscoped request's `org` throws when read. It builds `TActorContextBase` only: the top level wraps it
  (`server/lib/actor-context-builder.ts`) to add the audit configuration (`audit`), which needs the plan and projects,
  so every other caller gets a full `TActorContext` from the wrapper, never from this service.
- **A request reads its org at most once.** The user session check (`validateTokenOrgScope`) reads it with
  `actorContextService.findActorOrg` and the auth plugin hands it to `forRequest` as `org`, so don't add a second
  org read to either. Every other actor's org comes from `ActorOrgCache` (per process, 10s, off in tests): the
  sign-in policy never applies to them, and a user's org is never served from it, so a policy change applies on
  the user's next request.
- **SSO is a session property, checked once per request, never in a permission service.**
  `ssoSessionService.findSsoSessionRefusal({ principal, org })` applies the root org's `SsoPolicy` and looks the
  bypass up (the user's root org roles) only when the policy refuses. Flows that act on another org than the
  request's call it for that org.
- **Billing reads:** root-org lookup (`findRootOrgId`, `resolveRootOrgId`), the org's name and slug
  (`findOrganization`), and the billable actor count (`countBillableOrgActors`) with its billing portal breakdown.
  Identity create calls `within(tx).lockAndCountBillableOrgActors` with the scope from
  `licenseService.getSeatCountScope`; see "Sharing a transaction" in `../../AGENTS.md`.
- **Org age and size:** `findAgeAndMemberCount` (creation time, and accepted, active, non-ghost direct user members)
  for User Accounts' activation banner.
- **Account deletion reads:** `listOrgsWhereUserIsLastMember` and `listOrgsWhereUserIsLastAdmin` (primary) for User
  Accounts' deletion rules. Legacy `orgDAL.findOrgsWhereUserIsLastMember` and
  `membershipUserDAL.findOrgsWhereUserIsLastAdmin` run the same SQL for the rechecks inside the deletion transaction,
  so change both together.
- **Org membership management is owned here, for every kind of member.** `orgMembershipService` decides who may
  change an org's members (the org permission for that kind: `Member`, `Identity` or `Groups`, see
  `ORG_MEMBER_PERMISSIONS` in `models/permissions/org-permission-set.ts`), checks the privilege boundary and applies
  the org's rules (`OrgRoles`: built-in role slugs and that the org must keep an admin; `OrgLevel`: a sub-org links
  only its root org's groups), then writes through Access Control's `membershipService`. The plan is read here
  (`PlanFeature.Rbac`, only when a role is custom) and handed to Access Control as values.
  - Groups: `addGroup`, `updateGroup`, `getGroup`, `listGroups` write themselves.
  - Users, identities and a group's unlink: `authorizeUserUpdate`, `authorizeUserRemoval`, `authorizeIdentityAdd`,
    `authorizeIdentityUpdate`, `authorizeIdentityRemoval`, `authorizeGroupUnlink` decide the change, and the legacy caller, which still owns the
    transaction (PAM session termination, identity revocation markers, the org exit cleanup), applies it with
    `orgMembershipService.within(sealKnexTransaction(trx))`. A check only the actor's owner can make (the identity's
    org, a user updating itself, with legacy error classes) is passed in as a callback (`assertIdentity`,
    `assertTarget`) and runs at a fixed point between the org's own checks. Keep that order: clients rely on which
    refusal comes first. When the legacy org member update and removal paths and Machine Identities move, they become
    the callers and the callbacks move with them. A user's org exit is written by `within(tx).removeUsers` (the org row under the keep-an-admin
    rule, the self-removal refusal, the sub-org rows, the org's own groups); legacy `deleteOrgMembershipsFn` only adds
    the aliases and project access around it.
  - Sign-ins that provision an account (SSO, social sign-in) and invitations add users through `addUserMember`, in its
    own transaction after User Accounts committed the users: idempotent on user and org (returns who it added), the
    org's default role (`findDefaultMembershipRole`, a custom role stored by id) unless an `addition` from
    `authorizeUserAdd` names one, an optional inactive refusal, the users' org attributes, and the plan's seat check
    (`seatCheckVia`) read before the transaction and not locked, as legacy SSO always read it.
  - Invitations: `authorizeUserAdd` refuses in legacy's order (permission, privilege boundary, `InviteSeats.assertNotFull`,
    the caller's `assertInvitees`, a sub-org's root membership, the custom role and RBAC). On a free cloud plan the
    invitation passes `inviteSeatPlan`, and `addUserMember` takes the frozen `PgSqlLock.OrgInviteSeats` key
    (`organizationLocks.lockInviteSeats`, the same JS hash legacy pods take) before it counts seat holders
    (`billableActorStore.countSeatHolders`: every user member, invited or not, and the org's machine identities) and
    adds all the invitees or none (`InviteSeats.assertRoom`). Never count seat holders before taking that lock.
  - `organizationsService.findOrganizationWithAuthMethod` reads any org, root or sub-org, with its active SSO method,
    for mail that sends people to sign in to it.
  - Member reads (`findAllOrgMembers`, `listOrgUserAccess`, `getOrgMembership`) stay in legacy `org-service` for now:
    they return user profiles, which User Accounts will compose.
- **Org create and delete join the orchestrator's transaction.** `organizationsService.within(sealKnexTransaction(trx))`
  `.createOrganization` inserts the org and its creator's admin membership (through Access Control) and enforces the
  one-org-per-creator limit under the frozen `PgSqlLock.CreateOrganization` key (`data-access/organization-locks.ts`),
  tried rather than waited on; legacy `orgService.createOrganization` keeps the transaction because the product
  bootstraps (Cert Manager, PAM, Secret Scanning) run in it. `.deleteOrganization` deletes the row and emits
  `OrganizationModifiedEventV1` (defined here, frozen) in the same transaction; legacy `orgDeletionService` runs the
  other domains' cleanup first and keeps the transaction for the user-deletion path's last-member check. Seat sync,
  usage events and the new session after a delete wait for commit and stay with the caller.
- **The org's own reads and settings:** `organizationsService` (also the request's org with its PAM project, the
  user's org lists, the privilege-system upgrade) and `incidentContactsService`. Each write is one statement, so no
  transaction.
- **Router:** `router/organization-router.ts` serves `GET /api/v1/organization`, `/accessible-with-sub-orgs`,
  `/:organizationId`, the incident contacts under `/:organizationId/incidentContactOrg`,
  `POST /api/v2/organizations/privilege-system-upgrade` and `GET /api/v2/users/me/organizations`; the response schemas
  live in `router/organization-schemas.ts`. `router/org-group-membership-router.ts` serves list, link, read and update
  of org group memberships under `/api/v1/organizations/memberships/groups`; the unlink (DELETE) stays in the legacy
  router because
  `detachGroupFromOrg` runs legacy cleanup in its transaction (approver checks, resource rows, folder grants, alert
  recipients, PAM sessions); it removes the group's org and project rows through
  `orgMembershipService.within(tx).unlinkGroup`. Legacy writers that add an org member in their own transaction (the
  super-admin bootstrap, org create and join, the ghost user) use `orgMembershipService.within(tx).addMember`, which
  takes an invite status and address. Audit logs go through the Audit Log domain's
  `auditLogRecorderService`, called directly in each route on `req.actor` with the catalog's `EventType`.
- **Org roles:** `orgRoleService` (ce) decides an org's custom roles (the `Role` permission, `PlanFeature.Rbac`, the
  root-only subjects a sub-org's role can't grant, the external group mapping that blocks a delete) and lists the
  built-in roles from `OrgRoles.builtInRoles` with their fixed placeholder ids; Access Control stores custom roles. It
  also answers `GET /api/v1/organization/permissions`.
- **EE half (`ee/module.ts`, `OrganizationsEeModule`):**
  - `emailDomainService`: claim, verify over DNS (`clients/dns/`), list, delete, and `findManagedEmailReason` (User
    Accounts' `TManagedEmailPolicy`: SCIM on in any of the user's orgs, or the address on a domain an SSO-enforcing
    org verified), and `isDomainSsoEnforced` (User Accounts' `TSsoEnforcedDomains`: email signup refuses addresses on
    a domain an SSO-enforcing org verified). Claims and verifications take the
    frozen `PgSqlLock.EmailDomainCreationLock` key (`data-access/email-domain-locks.ts`), which pods of the previous
    release still take. The admin console (`superAdminService`) assigns and deletes through
    `assignEmailDomainAsInstanceAdmin` and `deleteEmailDomainAsInstanceAdmin`, which check no org permission or org
    plan: its route checks the instance admin, and it checks the instance's plan itself. `EmailDomainVerificationError` names are matched by clients; never rename them. Only legacy
    SCIM user changes (`scim-user-change-service.ts`) still read `email_domains` through `email-domain-fns`. User
    Federation's sign-in reads verified domains through this service, and `isEmailDomainOwnedBy`, which User Accounts' federated account port calls (as `TEmailDomainOwnership`) to decide
    whether the IdP profile sync may move an address.
  - `orgGroupService`: create, update, read and list groups (plan, privilege boundary, a rename bounded like adding a
    member, a linked group's name fixed in the sub-org) over Access Control's `TGroupManagementService`.
  - `subOrgService`: list, rename, join, plus `authorizeCreate`/`authorizeDelete` and `within(tx).createSubOrg` for
    legacy `sub-org-service`, which keeps create (product bootstraps in its transaction) and delete (org deletion).
    Sub-orgs are checked against the root org, so a request made inside a sub-org builds a root-org actor first.
- **EE routers** (`ee/router/`): email domains, org roles and permissions, groups (POST, GET, GET /:id, PATCH) and
  sub-orgs (GET, PATCH, POST /:id/memberships). Mounted from `server/routes/v1/organizations-ee-routers.ts`, which
  passes the audit log recorder and a `TTelemetryRecorder` (`domains/lib/telemetry`) over the legacy telemetry service;
  routes send `PostHogEventTypes` directly. Group delete, group members and sub-org create and delete stay in the
  legacy routers.
- **Registers with License:** `domains.ts` passes `organizationsService` as the `orgDirectory` of `license.register`.
  License counts the seat meters from it. Its billable actor reads of `users` and `identities` stay here until Machine
  Identities owns identities, so seats keep one count under one lock.
- **Declared exception:** it reads tables other domains own: `projects` (Projects); `memberships`,
  `membership_roles`, `groups`, `user_group_membership` and `identity_group_membership` (Access Control); `users`
  (User Accounts); `saml_configs`/`oidc_configs`/`ldap_configs` for an org's `orgAuthMethod` (User Federation); and
  `identities`, which no domain owns yet. Don't add to this list. Its org rows carry columns other domains own (login, MFA, secret sharing, AI, billing). Updating
  those (`PATCH /api/v1/organization/:id`) stays in legacy `orgService.updateOrg` for now. Each read moves behind its owner's
  service. Also read, never written: `organizations.authEnforced` and `scimEnabled` (email domain management, in
  `EmailDomainStore.listOrgManagementFlags`) and `external_group_org_role_mappings` (User Federation's).
- **Declared exception, SSO columns on the org row:** `authEnforced`, `scimEnabled`, `googleSsoAuthEnforced`,
  `googleSsoAuthLastUsed`, `bypassOrgAuthEnabled` and `ssoMfaTrust` belong to User Federation, whose
  `OrgSsoSettingsStore` is their only domain writer. `OrganizationStore` never writes them, and the legacy writers move
  to User Federation (see `../user-federation/AGENTS.md`). The `organizations` foreign keys that cascade an org delete
  into User Federation's tables stay until it consumes `OrganizationModifiedEventV1`. Sub-org rows are written only
  through `organizationsService` (`within(tx).createSubOrganization`, `renameSubOrganization`), which uses
  `OrganizationStore`; `ee/data-access/sub-org-store.ts` only reads them.
- Tests: model and service tests run on Access Control's in-memory grant store and `testing/` helpers; the counters
  and `findActorOrg` are pure SQL, tested on Postgres (`*.integration-test.ts`). License uses
  `FakeOrganizationsService`.
