# Organizations domain

What every request and every domain needs about orgs (Org Core): the org container and its membership rules. The
org admin plane (org roles, incident contacts, invitations, groups and their user members, sub-orgs) is Org Management
(`../org-management/AGENTS.md`),
built after this domain; something another domain needs stays here.

- **Org permission:** `orgPermissionService.getOrgPermission({ actor, orgId?, scope? })` returns an `OrgPermission`
  built from the actor's org roles and privileges (`OrgRoles`: built-in roles as defined in
  `models/permissions/org-permission-set.ts`, a custom role or privilege as its own rules). It refuses another org, a
  non-member and the wrong org level with the legacy messages. A delegated OAuth token keeps only what its scopes
  allow and holds no roles (`hasRole` is false). `getOrgPermissionByRoles` and `getGrantPermissions` build
  permissions from roles and from another member's grants, for privilege boundaries. For a boundary use
  `heldRolePermissions` (what a member holds now, unresolved roles skipped) and `boundedRolePermissions` (the roles
  being granted that need a bound, `[]` when none do).
- **Actor context:** `actorContextService.forRequest({ principal, org } | { principal, orgId })` builds `req.actor` once per
  request (the org with its root's SSO policy, read through `OrganizationStore.findActorOrg`) and returns any SSO
  refusal for the auth plugin to turn into a 401; `forPrincipal` and `system` build one for queues, crons and
  consumers. An unscoped request's `org` throws when read. It builds `TActorContextBase` only: the top level wraps it
  (`server/lib/actor-context-builder.ts`) to add the audit configuration (`audit`), which needs the plan and projects,
  so every other caller gets a full `TActorContext` from the wrapper, never from this service.
- **A request reads its org at most once.** The user session check (`sessionService.resolveOrgScope`) reads it with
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
- **Org rows other domains compose with:** `findCreatedAt` (User Accounts' activation banner, which counts members
  through Access Control), and `listRootOrgTrees` (each root among the ids with its sub-org ids) and `listOrgNames`,
  which User Accounts' deletion rules combine with Access Control's membership reads. Answer such questions here with
  org columns only and let the caller pass member ids in or combine the results; never join another domain's table.
- **Org rows carry no SSO method.** Which SAML, OIDC or LDAP config is active is User Federation's, and Org Core is
  built before it, so Org Core never answers `orgAuthMethod`. A caller that needs it composes the org row with User
  Federation's `findOrgAuthMethods` (Org Management's org list routes and invitation links, Federation's own SSO
  redirect and SCIM). Don't add it back here through a register call.
- **Org membership management is owned here, for every kind of member,** one service per kind:
  `orgUserMembershipService`, `orgIdentityMembershipService` and `orgGroupMembershipService`
  (`services/org-<kind>-memberships/`). Each decides who may change an org's members (the org permission for that kind: `Member`, `Identity` or `Groups`, see
  `ORG_MEMBER_PERMISSIONS` in `models/permissions/org-permission-set.ts`), checks the privilege boundary and applies
  the org's rules (`OrgRoles`: built-in role slugs and that the org must keep an admin; `OrgLevel`: a sub-org links
  only its root org's groups), then writes through Access Control's `membershipService`. The plan is read here
  (`PlanFeature.Rbac`, only when a role is custom) and handed to Access Control as values. What more than one kind
  needs (`orgPlanFlags`, and the `addMember` / `applyChange` writes users and identities share) lives in
  `services/helpers/org-members.ts`; put a new shared rule there, not in one kind's service.
  - Groups: `addGroup`, `updateGroup`, `getGroup`, `listGroups` write themselves.
  - Users, identities and a group's unlink: `authorizeUserUpdate`, `authorizeUserRemoval`, `authorizeIdentityAdd`,
    `authorizeIdentityUpdate`, `authorizeIdentityRemoval`, `authorizeGroupUnlink` decide the change, and the legacy caller, which still owns the
    transaction (PAM session termination, identity revocation markers, the org exit cleanup), applies it with
    that kind's service's `within(sealKnexTransaction(trx))`. A check only the actor's owner can make (the identity's
    org, a user updating itself, with legacy error classes) is passed in as a callback (`assertIdentity`,
    `assertTarget`) and runs at a fixed point between the org's own checks. Keep that order: clients rely on which
    refusal comes first. When the legacy org member update and removal paths and Machine Identities move, they become
    the callers and the callbacks move with them. A user's org exit is written by `within(tx).removeUsers` (the org row under the keep-an-admin
    rule, the self-removal refusal, the sub-org rows, the org's own groups); legacy `deleteOrgMembershipsFn` only adds
    the aliases and project access around it.
  - Sign-ins that provision an account (User Federation's SSO and social sign-in) and Org Management's invitations
    add users through `addUserMember`, in its own transaction after User Accounts committed the users: idempotent on user and org (returns who it added), the
    org's default role (`findDefaultMembershipRole`, a custom role stored by id) unless an `addition` from
    `authorizeUserAdd` names one, an optional inactive refusal, the users' org attributes, and the plan's seat check
    (`seatCheckVia`) read before the transaction and not locked, as legacy SSO always read it.
  - Invitations: `authorizeUserAdd` refuses in legacy's order (permission, privilege boundary, `InviteSeats.assertNotFull`,
    the caller's `assertInvitees`, a sub-org's root membership, the custom role and RBAC). On a free cloud plan the
    invitation passes `inviteSeatPlan`, and `addUserMember` takes the frozen `PgSqlLock.OrgInviteSeats` key
    (`organizationLocks.lockInviteSeats`, the same JS hash legacy pods take) before it counts seat holders
    (`billableActorStore.countSeatHolders`: every user member, invited or not, and the org's machine identities) and
    adds all the invitees or none (`InviteSeats.assertRoom`). Never count seat holders before taking that lock.
  - Decide on the `Organization` model (`findAnyOrganization`, `findRootOrganization`), never on the org's row.
    `TOrganizationView` is the whole row, columns other domains own included, and only routes that return the org
    read it. Ask User Federation for `authEnforced`, `scimEnabled` and `bypassOrgAuthEnabled`
    (`orgSsoSettingsService.findSettings`); the model doesn't carry them.
  - Member reads (`findAllOrgMembers`, `listOrgUserAccess`, `getOrgMembership`) stay in legacy `org-service` for now:
    they return user profiles, which Org Management will compose.
- **Org create and delete join the orchestrator's transaction.** `organizationsService.within(sealKnexTransaction(trx))`
  `.createOrganization` inserts the org and its creator's admin membership (through Access Control) and enforces the
  one-org-per-creator limit under the frozen `PgSqlLock.CreateOrganization` key (`data-access/organization-locks.ts`),
  tried rather than waited on; legacy `orgService.createOrganization` keeps the transaction because the product
  bootstraps (Cert Manager, PAM, Secret Scanning) run in it. `.deleteOrganization` deletes the row and emits
  `OrganizationModifiedEventV1` (defined here, frozen) in the same transaction; legacy `orgDeletionService` runs the
  other domains' cleanup first and keeps the transaction for the user-deletion path's last-member check. Seat sync,
  usage events and the new session after a delete wait for commit and stay with the caller.
- **The org's own reads and settings:** `organizationsService` (also the request's org, the user's org lists, which it
  builds from Access Control's `listOrgMembershipsReaching`, the privilege-system upgrade, the sub-org reads Org
  Management's `subOrgService` builds on, whose `accessibleTo` filter takes the org ids from Access Control). Each write
  is one statement, so no transaction.
- **No router.** Org Management's `organization-router.ts` serves the org routes over `organizationsService`. The
  response schemas stay here in `router/organization-schemas.ts` (`sanitizedOrganizationSchema`,
  `OrgWithSubOrgsSchema`), because legacy routers return orgs in the same shape. The legacy unlink of an org group (DELETE)
  runs legacy cleanup in its transaction (approver checks, resource rows, folder grants, alert recipients, PAM
  sessions) and removes the group's org and project rows through `orgGroupMembershipService.within(tx).unlinkGroup`. Legacy writers that add an org member in their own transaction (the
  super-admin bootstrap, org create and join, the ghost user) use `orgUserMembershipService.within(tx).addMember`, which
  takes an invite status and address. Audit logs go through the Audit Log domain's
  `auditLogRecorderService`, called directly in each route on `req.actor` with the catalog's `EventType`.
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
    whether the IdP profile sync may move an address. `listVerifiedDomains` (lowercased, no permission check) is for
    Alerting's email recipients and always reads the root org's domains, because a sub-org can't manage its own in
    the UI. The SSO and SCIM ownership checks stay on the exact org.
- **EE router** (`ee/router/email-domain-router.ts`), mounted from `server/routes/v1/organizations-ee-routers.ts`,
  which passes the audit log recorder and a `TTelemetryRecorder` (`domains/lib/telemetry`); routes send
  `PostHogEventTypes` directly.
- **Registers with License:** `domains.ts` passes `organizationsService` as the `orgDirectory` of `license.register`.
  License counts the seat meters from it. Its billable actor reads of `users` and `identities` stay here until Machine
  Identities owns identities, so seats keep one count under one lock.
- **Declared exception, billable actor counts:** `BillableActorStore` reads `memberships`,
  `user_group_membership`, `identity_group_membership`, `projects`, User Accounts' `users` and `identities` (which no
  domain owns yet), so seats keep one count under one lock (see "Registers with License"). Every other read of another domain's
  table goes through its owner's service. Don't add to this list.
- **Declared exception, org-row columns other domains own:** login, MFA, secret sharing, AI and billing columns live
  on `organizations`. Updating those (`PATCH /api/v1/organization/:id`) stays in legacy `orgService.updateOrg` for
  now. The AI columns (`aiConnectionId`, `aiModel`) are the exception: only the AI domain touches them, through
  `organizationsService.findAiSettings` / `updateAiSettings`, which check nothing (AI does the checks). Also read, never written: `organizations.authEnforced` and `scimEnabled` (email domain management, in
  `EmailDomainStore.listOrgManagementFlags` and `isOrgAuthEnforced`), since Organizations EE is built before User
  Federation and can't ask its `orgSsoSettingsService`.
- **Declared exception, SSO columns on the org row:** `authEnforced`, `scimEnabled`, `googleSsoAuthEnforced`,
  `googleSsoAuthLastUsed`, `bypassOrgAuthEnabled` and `ssoMfaTrust` belong to User Federation, whose
  `OrgSsoSettingsStore` is their only domain writer. `OrganizationStore` never writes them, and the legacy writers move
  to User Federation (see `../user-federation/AGENTS.md`). The `organizations` foreign keys that cascade an org delete
  into User Federation's tables stay until it consumes `OrganizationModifiedEventV1`. Sub-org rows are written only
  through `organizationsService` (`within(tx).createSubOrganization`, `renameSubOrganization`), which uses
  `OrganizationStore`; `ce/data-access/sub-org-store.ts` only reads them.
- Tests: model and service tests run on Access Control's in-memory grant store and `testing/` helpers; the counters
  and `findActorOrg` are pure SQL, tested on Postgres (`*.integration-test.ts`). License uses
  `FakeOrganizationsService`.
