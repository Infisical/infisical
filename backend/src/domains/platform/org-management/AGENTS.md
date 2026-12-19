# Org Management domain

The org admin plane: what only routes, workers and legacy orchestrators call, never a product or another domain. Org
roles, incident contacts, org invitations, org group memberships, groups, their user members and sub-orgs. Organizations (Org Core,
`../organizations/AGENTS.md`) is the org container and its membership rules; Org Management sits above it, User
Accounts and User Federation in `createDomains`, so it may depend on all of them. Something another domain needs goes
to Org Core.

- **No domain imports it.** Lint (`.oxlintrc.json`) refuses `@app/domains/platform/org-management/**` anywhere under
  `src/domains` except `domains.ts`; only legacy code, routes and `domains.ts` reach it. Its own files import each
  other relatively. It never imports User Federation or another domain's `ee/` either: what it needs from them is a
  port in `services/dependencies.ts` that `domains.ts` fills (`TExternalGroupRoleMappings`, `TEmailDomainOwnership`,
  `TOidcEmailPolicy`, `TOrgSsoMethods`, and in EE `TOidcGroupSync` and `TUserGroupMemberships`).
- **No `server.services` entries.** Its routers and the legacy routers that call it get its services as register
  arguments from `server/routes/v1/index.ts` and `v2/index.ts`.
- **Tables:** it owns `incident_contacts`, which only its own routes read. Everything else goes through its owner:
  org rows and sub-org rows through Org Core's `organizationsService` (`findSubOrganization`,
  `findSubOrganizationBySlug`, `listSubOrganizations`, `within(tx).createSubOrganization`, `renameSubOrganization`),
  user and group membership through Org Core's `orgUserMembershipService` and `orgGroupMembershipService`, roles and groups through Access Control, users
  through User Accounts' `userService` and `inviteeAccountService`, and user group members through User Accounts EE's
  `userGroupMembershipService`. Never add a store over another domain's table here; add the read to the owner's
  service.
- **Org roles (`orgRoleService`, ce):** an org's custom roles (the `Role` permission, `PlanFeature.Rbac`, the
  root-only subjects a sub-org's role can't grant, a User Federation group mapping that blocks a delete, asked
  through `TExternalGroupRoleMappings`, which `domains.ts` passes in since no domain imports User Federation) and the built-in
  roles from Org Core's `OrgRoles.builtInRoles` with their fixed placeholder ids; Access Control stores custom roles.
  It also answers `GET /api/v1/organization/permissions`.
- **Org routes (`router/organization-router.ts`, ce):** `GET /api/v1/organization`, `/accessible-with-sub-orgs`,
  `/:organizationId`, `POST /api/v2/organizations/privilege-system-upgrade` and `GET /api/v2/users/me/organizations`,
  over Org Core's `organizationsService` and `sanitizedOrganizationSchema`. `GET /` and `/accessible-with-sub-orgs` add
  `orgAuthMethod` from `TOrgSsoMethods`, and `GET /:organizationId` adds `pamProjectId` from Projects'
  `findNewestProjectId`; it can take both directly because Org Management is built after them.
- **Incident contacts (`incidentContactsService`, ce):** `/api/v1/organization/:organizationId/incidentContactOrg`.
  Each write is one statement, so no transaction.
- **Invitations (ce), one service per flow:** `invitationService.inviteToOrg` (the legacy invite routes and the project
  and Certificate Manager member adds), `invitationResendService` (`resendInvitation`, and
  `resendInvitationAsServerAdmin` with no permission check, quota or reminder stamp), `invitationVerificationService`
  (`verifyInvitation`) and `invitationReminderService` (the daily `notifyInvitedUsers`, legacy
  `resource-cleanup-queue`). They share `InvitationMailService`, which builds every invitation link (signup, SSO login,
  sub-org) and sends the mail, and `InviteQuotaService`, the free-plan daily quota; neither is exposed by the module.
  - Order: Org Core's `authorizeUserAdd` (with the SSO-enforced domain and `TOidcEmailPolicy` checks and the invite
    size), then User Accounts' `inviteeAccountService.provisionInvitees` in its transaction, then Org Core's
    `addUserMember` in its own, then mail. A failed add leaves the accounts: a retry reuses them, and User Accounts'
    orphan sweep removes the rest, which is why provisioning touches every unaccepted account it reuses.
  - Only Access Control's `membershipService.markInvited` stamps `lastInvitedAt`; never write `memberships` here.
  - The free-cloud daily quota is the `InviteQuota` model over `InviteQuotaCache` (`ce/data-access/`), whose
    `KeyStorePrefixes` key and TTL are frozen: pods of the previous release count the same day under the same key.
- **Org group memberships:** `ce/router/org-group-membership-router.ts` serves list, link, read and update under
  `/api/v1/organizations/memberships/groups` over Org Core's `orgGroupMembershipService`. The unlink (DELETE) stays in the
  legacy router because `detachGroupFromOrg` runs legacy cleanup in its transaction.
- **Identity org memberships (`identityOrgMembershipService`, ce):** add, update (roles, `isActive`), get, list and
  available identities for `/api/v1/organization/identity-memberships`, `/available-identities` and
  `/identities/available` (`ce/router/identity-org-membership-router.ts`, given the service and the audit log recorder
  from `v1/index.ts`). It authorizes through Org Core's `authorizeIdentityAdd` / `authorizeIdentityUpdate`, reads
  identities through Machine Identities' `identityService` (no permission checks there) and its page through
  `OrgIdentityListing.pageOrgMemberships`, and
  writes through Org Core's `orgMembershipService.within(tx)` and Machine Identities' `accessTokenService.within(tx)`
  revocation markers in one Org Management transaction; `bumpRevocationVersion` runs after commit. Revoke or restore
  follows `wasActive` read under the row lock, so decide on it, not on an earlier read. Removal (DELETE) stays in
  legacy `membership-identity-service` because its transaction runs project access revocation, alerts and application
  cleanup.
- **Identity listings (`identityListingService`, ce, `ce/services/identity-listings/`):** the v1 `/api/v1/identities`
  list, search, get and project memberships, the v2 `/api/v2/identities/search` and `/search/count`, and v2
  `/api/v2/organizations/:orgId/identity-memberships` (`ce/router/identity-listing-router.ts`). `OrgIdentityListing`,
  and Project Management's `ProjectIdentityListing`, load the whole scope into memory: Access Control's memberships
  with their roles (`listScopeIdentityMemberships`) and Machine Identities' `listIdentityFacts`, then filter, sort,
  count and page in Node (`lib/search-resource/membership-search.ts`); only the page's auth methods, metadata and
  projects are read after. No one domain owns both the name and the membership, so don't push a sort or a page back
  into SQL by joining their tables. That is sized for the largest org holding about 1.2k identities; Access Control
  logs a warning for a read over 50k memberships. Leave out memberships without a role before paging, except in the
  counts and the project member list, as the SQL they replaced did. Keep the filter
  matching the SQL it replaced: a role term is checked per role row, together with the name and `$or` terms on that
  same row (`compileMembershipSearch`), and strings sort by code point, which is what Postgres does on the default
  Alpine image. The v2 search checks a conditional project Read(Identity) rule per row through the `visible` callback
  (`search-access.ts`) before it counts and pages.
- **User member search (`userMemberSearchService`, ce):** finds an org's user members by name, username or email, or
  by user id, with no permission check; Audit Log Streams' AI filter gets it from `domains.ts` as `TOrgUserSearch`.
  It composes Access Control's org memberships with User Accounts' users like the identity listings, and keeps the
  rows of legacy `membershipUserDAL.findUsers`: the user's own org row in any status, active or not, holding a role,
  no ghosts. The search loads every member's membership, then reads their users in batches of 1,000
  and stops once it has enough matches.
- **EE (`ee/module.ts`, `OrgManagementEeModule`):**
  - `orgGroupService`: create, update, read and list groups (plan, privilege boundary, a rename bounded like adding a
    member, a linked group's name fixed in the sub-org) over Access Control's `TGroupManagementService`.
  - `subOrgService`: list, rename, join, plus `authorizeCreate`/`authorizeDelete` and `within(tx).createSubOrg` for
    legacy `sub-org-service`, which keeps create (product bootstraps in its transaction) and delete (org deletion).
    Sub-orgs are checked against the root org, so a request made inside a sub-org builds a root-org actor first.
  - `userGroupMemberService`: an admin adding or removing a user in a group the actor's org owns
    (`ee/router/group-member-router.ts`, POST and DELETE `/api/v1/groups/:id/users/:username`). It checks group edit,
    ownership, an OIDC config that manages group memberships (`TOidcGroupSync`) and the privilege boundary, then
    writes through User Accounts EE's `addUsers` / `removeUsers` (`TUserGroupMemberships`), which keep the legacy
    refusals.
  - EE routers (`ee/router/`): org roles and permissions, groups (POST, GET, GET /:id, PATCH), group user members and
    sub-orgs (GET, PATCH, POST /:id/memberships), re-exported from `domains.ts` and mounted from
    `server/routes/v1/organizations-ee-routers.ts`, which passes the audit log recorder and a `TTelemetryRecorder`.
    Group delete, the member lists, machine identity members and sub-org create and delete stay in the legacy
    routers.
- Tests: service tests run on Org Core's `buildOrganizations`, User Accounts' `buildUserAccounts` and Access Control's
  in-memory doubles; the incident contact store runs its contract in memory and on Postgres, and
  `ce/testing/org-management-module.ts` builds the module on Postgres for integration tests.
