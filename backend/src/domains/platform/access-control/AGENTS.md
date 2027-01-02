# Access Control domain

Who holds what: memberships at the org, project and resource scopes with their role assignments, custom roles,
additional privileges (folder grants included), groups and their members, and identity attributes. It does not
know what any role means: every scope owner (Organizations, Projects, each product) decides that, and builds its
permission from what Access Control returns.

- **Reads go through one read-only `GrantStore`** over `memberships`, `membership_roles`, `roles`,
  `additional_privileges`, `groups`, `user_group_membership`, `identity_group_membership` and `identity_metadata`,
  so a check costs the round trips it always has. An identity's attribute read starts from `identities`, which
  brings back its current name (`ActorGrants.actorName`, for `{{identity.username}}` conditions) in the same
  round trip; nothing reads the name per request, so don't add that read to the auth plugin. New code reads them
  only through `actorGrantsService`, `roleService`, `groupService` and `membershipService`. Listings that join a
  group's name and filter, sort and page by it (`groupService.listGroupMemberships` / `findGroupMembership`) read
  through `MembershipStore`, a read-only shape (`TGroupMembershipView`) rather than a model; scope
  owners authorize before calling them.
- **Other domains read memberships and attributes in bulk through `membershipService`**, never by joining the
  tables: `listAttributes` (metadata of many users or identities; give `orgId` to narrow user rows to an org),
  `listDirectIdentityIds` (identities with a row of their own in a scope), `listIdentitiesWithActiveOrgAccess`,
  `countIdentitiesInProjects`, and the identity listing reads (`listScopeIdentityMemberships`, a whole scope's
  identity memberships with every role, and `listIdentityOrgLogins`).
  Add a read here when a domain needs another shape.
- **`ActorGrants` is what an actor holds at one scope**, groups expanded. `active(now)` gives the `Grant`s in force
  (expired temporary roles and privileges dropped on every read, whatever a cache holds); `distinctActiveGrants`
  is what a privilege boundary compares against (each role once by slug, no-access left out, then privileges).
  A `Grant` is a built-in slug or a custom role or privilege with its own rules; `isBuiltIn("admin")` is never
  true for a custom role, whatever it is called.
- **Rule order is the precedence.** CASL lets the last matching rule decide. `RuleSet.merge` holds roles together
  with cannot rules last (a deny from one role is not undone by another's allow); `then` puts a later layer after
  (it decides where it matches). Product-specific orderings (Secrets' folder grants, a project admin's resource
  rules) live in the product, built from these two.
- **`Permission` is the check.** `can` / `assert({ action, subject, fields })`; `assert` throws
  `PermissionDeniedError` with the denial the 403 body and the permission-denied audit log report.
  `toAbility()` is for legacy code that still reads a CASL ability.
- **`ActorPermission` is the requesting actor's permission** (`OrgPermission` and `ProjectPermission` extend it).
  Its owner passes `actor.org.shouldUseNewPrivilegeSystem` when it builds one, so `assertBounds` (refuses a change
  to another actor's roles or privileges, with `PermissionDeniedError` named `PermissionBoundaryError`) and
  `boundsViolations` (the missing permissions instead) never take the flag from callers. A target's permission
  stays a plain `Permission`, which has no bounds methods.
- **Role slugs resolve through `roleService.resolveRoles`**: the owner passes its built-in slugs, every other slug
  is read as one of its custom roles, and a missing one is refused unless `ignoreUnresolvedRoles` is set.
- **Custom roles are managed through `roleService`** (`createRole`, `updateRole`, `deleteRole`, `listRoles`,
  `findRoleById`, `findRoleBySlug`, `findProjectRole`, over `RoleStore`) for any owner. It keeps only the rules every
  custom role follows: a slug unique per owner, rules that template only `{{identity.*}}` (checked on the packed rules
  JSON-encoded twice, the form stored roles were checked in, so don't change the encoding), and no delete
  while a membership role uses it (the assignment foreign key catches one added after the count). Who may manage
  roles, the RBAC plan and built-in roles belong to the owner (Org Management's `OrgRoleService`, Project Management's
  `ProjectRoleService`). A new project copies its template's roles as stored with `Role.copyStored` and
  `within(tx).createRoles`, skipping the template check they passed when saved.
- **Groups are EE.** `ee/` `GroupManagementService` creates a group with its org membership in one transaction,
  renames it and replaces its org role, and reads an org's groups: through its org membership (`findOrgGroup`,
  `listOrgGroups`, a root org's linked groups included), or only the groups the org owns, from `groups` alone
  (`listOwnGroups`, `findOwnGroup`, and `within(tx).findOwnGroup` / `findOwnGroupByName` for SCIM). They return the
  `Group` model (`ce/models/group.ts`), which owns the group's rules: ask `group.isOwnedBy(orgId)` instead of comparing
  `orgId`, pass no slug to `createGroup` to have one derived, and never slugify a renamed slug yourself (`Group.rename`
  does). `listOrgGroups` returns one `TOrgGroupRoleEntry` (`{ group, role, roleId }`) per role, and
  `groupService.findGroupsByIds` / `findUserGroupsInOrg` return `Group` too. `GroupStore` has
  no in-memory double; `testing/own-groups-contract.ts` runs the own-group reads on `InMemoryGroupManagementService`
  and on Postgres. Other domains take `TGroupManagementService`
  (defined in `ce/services/dependencies.ts`, wired in `domains.ts` from `AccessControlEeModule`); tests use
  `testing/in-memory-group-management-service.ts`. Group deletion stays with its legacy writer (see Deferred
  legacy writers).
- **Group members are written through `groupMemberService.within(tx)`** (`GroupMemberStore` over
  `user_group_membership` and `identity_group_membership`), always in the caller's transaction. `addMembers` takes
  the org-access locks, refuses an actor with no membership in the group's org, skips actors already in, and emits
  `GroupMembershipAddedEvent` for those not pending (additive changes only: it is in the outbox). `removeMembers`
  deletes pending rows too and emits the frozen `GROUP_MEMBERSHIP_REMOVED_EVENT`. Neither cleans anything up or
  writes keys: the legacy consumers in `ee/services/group-membership-cleanup/` do, after commit. `removeMembers`
  locks the group's project membership rows in id order before deleting, so a grant's reach check
  (`lockUserProjectMemberships`) waits for it; keep that lock and that order. Org Management's EE
  `userGroupMemberService` decides who may change user members, and User Accounts' EE `userGroupMembershipService`
  their pending status. `within(tx).findMembers` and `listUserIds` (every user in the group, pending ones included)
  read in that transaction, so a caller decides its adds and removes on what is committed.
- **Caching:** `getCachedProjectGrants` serves an actor's project grants from `ActorGrantsCache` (Redis, marker 10s,
  data 10 min) while their fingerprint (memberships at the org, project and its resources, role assignments, custom
  roles, project privileges, attributes, an identity's name) is unchanged, so a membership or role change needs no invalidation call.
  Org and resource grants are read on every call.
- **Actors:** memberships, grants and privileges name their holder with `Actor` (`domains/lib/actor-context`);
  permission reads take `TPrincipalActor`, privilege writes `Actor<TPrivilegeHolderKind>`. Every kind-to-column mapping
  is an exhaustive record (`MEMBERSHIP_ACTOR_COLUMNS` in `ce/models/membership.ts`, `PRIVILEGE_ACTOR_COLUMNS` in
  `ce/models/privilege.ts`, the rest in `ce/data-access/actor-columns.ts`), so adding a kind is a compile error until
  each store maps it. The steps for a new kind are in `src/domains/AGENTS.md` (Actors).
- **Writes go through `membershipService`** (`MembershipStore` over `memberships` + `membership_roles`,
  including the counts and access checks a write depends on, and `PrivilegeStore`). It stores rows
  and enforces only rules about the rows: at least one permanent role, temporary roles need a start and a range,
  custom role slugs resolve to the scope's roles, an actor added to a project must still reach its org
  (`parentAccess`), and a role the owner names in `mustRetainRole` stays held (the owner also says who counts as a holder and whether
  the rule applies to a scope that already has none: `TRetainRole`). What a role means, who may change a
  membership and the plan (passed in as `plan` flags, never read here) belong to the scope owner, which calls in after
  its own checks. Don't reword its refusal messages: API callers already see them.
- **Reads for project listings:** `membershipService.pageReachableProjects({ actor, orgIds, type, limit, offset })` (a
  page of the live projects in the orgs the actor holds a project membership in, directly or through one of its groups,
  whatever the row's state, by lower(name) then id, with the total) and `findOrgsWithActiveMembership({ actor, orgIds })`
  (an actor's direct org row decides on its own; without one, any active group row does; status accepted or unset:
  `Membership.activeOrgIds`). Both read the replica through `MembershipStore`.
- **`findPrincipalsInScopes` is the one rule for who is in an org or project scope now** (`membershipService` and
  `within(tx)`; Alerting validates, sends and prunes recipients with it, so the three can't disagree). A user needs
  their own active, accepted org row and, at a project, a project row of their own or of a group they are in. It reads
  no roles (expired temporary access still counts), no project deletion (a restored project keeps its people), and
  not `isPending`, which is never cleared after signup and which grants ignore too. Don't add a filter on any of the
  three. `findUsersWithAcceptedOrgAccess` adds the sub-org path through a linked group and is stricter than
  `findUsersWithActiveOrgAccess` (an invited own row, or a group-only account that never finished signup, gets no
  access). Access Control never reads `users`: callers load ghost and signup state from User Accounts, leave ghosts
  out, and pass signup state as `TUserAccountState`.
- **Declared exception: `projects` (id, orgId, type, deleteAfter, name).** `MembershipStore.pageReachableProjects`
  joins it to filter and order the page, and `PrivilegeStore.deleteForActorsInOrgs` selects an org's projects (pending deletion included) in its delete, so org
  exit never binds every project id of a large org. Nothing here writes it.
- **Locks are frozen and taken in the legacy order** (`data-access/access-control-locks.ts`): the same keys as
  `PgSqlLock.OrgAccessReconcile`, `OrgAccessReconcileScope` and `LastAdminGuard`, through `pgAdvisoryLockHashText`.
  Last-admin: the guard lock, then the count, then the write. Org access: the tenant lock (shared, or exclusive above
  `ORG_ACCESS_LOCK_ESCALATION_THRESHOLD` actors), then each actor's lock in sorted, lowercased order. Membership rows:
  `FOR UPDATE` in id order. Legacy writers that still take these locks themselves therefore serialize with Access
  Control; a test asserts the keys equal `PgSqlLock`'s.
- **`membershipService.within(tx)` joins a caller's transaction** (`TMembershipsTransaction`: add, change and remove
  members; revoke the actors' project access across an org's projects; remove them from the org's own groups; replace
  or delete their attributes; the org-access lock, with or without the recheck, or `assertActiveOrgAccess` to refuse
  with the project-add message; `findMember`, `findMembersByIds` and `findMembersByActors` read in the transaction; `removeAllInScope` for a scope being deleted,
  which emits nothing because the scope's own event covers it; `removeResourceMembershipsInProjects` for the
  resource rows of actors leaving projects, also without an event), a deliberate join like KMS Core's and Events'. It
  exists so a scope owner can write a membership atomically with its own write (an org and its creator's admin
  membership, a machine identity and its memberships in Machine Identities' `IdentityLifecycle`) and so legacy orchestrators that keep their transaction (`deleteOrgMembershipsFn`,
  `removeIdentityFromOrg`, the org-access reconcile, `projectAccessRevokeService.revokeActorsInOrgs`,
  `applicationMembershipCleanupService`, `detachGroupFromOrg`, the super-admin bootstrap, org create and join, and the
  ghost user's org and project admin rows) stay atomic with the legacy deletes they make beside it. Resolve
  custom roles with `resolveRoles` before the transaction; nothing in it calls the network or a cache.
  `changeMembership` locks the row (after the last-admin lock when a role must stay held) and returns what it read
  under that lock, so a caller deciding on the previous state (identity token revocation) reads committed state.
- **Removal emits events in the write's transaction.** Org scope: `organization.membership.removed.v1` for users and
  identities (the definitions in `services/helpers/membership-events.ts`, frozen; `services/org/org-membership-events.ts`
  re-exports them for legacy emitters). Project and resource scopes: `access-control.membership.removed.v1`. A
  group's org link removal is still emitted by its legacy orchestrator, which snapshots the members. A path that removes
  through Access Control must not emit the org removal itself (one event per removal); pass
  `emitRemovalEvent: false` for rows another emitted event already covers (an org exit's sub-org rows, which the
  reconcile consumer expands to).
- **Additional privileges go through `privilegeService`** (`PrivilegeStore` over `additional_privileges`): a user's or
  identity's own privileges in one project, created, changed, deleted, read and listed. Rules live on the `Privilege`
  model: names are unique per actor and project (folder grants included), temporary access needs a start time and a
  range and ends the range after the start, and rules may template only `{{identity.*}}`. Folder grants share the table
  but are never found, changed or deleted here (they belong to Secrets' folder-permission service). No permission
  checks: Projects EE (`projectPrivilegeService`) authorizes and calls in. The approval listing
  (`listPrivilegesWithApprovalStatus`) reads the approval tables until Approvals owns both.
- **A privilege from an approval grant (`grantId`) shares the grant's transaction.** Every path here that deletes
  privileges must report their `grantId`s through `DeletedPrivilegeGrants.within(tx).report`, or the grants stay
  active. See "Approvals and Access Control share a transaction" in `domains/AGENTS.md`.
- **Project favorites** live on the user's own org membership row (`projectFavorites`). `membershipService`
  `getProjectFavorites` / `setProjectFavorites` refuse a non-member, and a group-only member on set, and keep only
  projects the user is a direct member of. `membershipService.listUserOrgMemberships` lists a user's direct org
  memberships (User Accounts' account recovery reads it).
- **Membership reads other domains compose with** instead of joining `memberships`: `listOrgMembershipsReaching`
  (every org row an actor holds, directly or through a group; Organizations' org lists, MFA orgs and sub-org
  `accessibleTo`), `pageSignInUserIds` and `listOrgsWhereUserIsLastRoleHolder` (User Accounts' deletion rules),
  `countAcceptedUserMembers` and `pageAcceptedUserMemberIds` (the activation banner),
  `listUserMemberIdsHoldingRole` (users whose own org row holds a role, any status; User Accounts' member search),
  `listUserRoleAssignmentsInOrgs` (the users holding a role on their own org row; Federation's SCIM token expiry
  notices and Gateway's offline gateway and relay alerts), `findUsersWithActiveOrgMembership` (`findOrgsWithActiveMembership`'s rule for one org and a page of users;
  the OAuth Server's MCP connections), and in a caller's transaction
  `within(tx).countAcceptedUserOrgs` (the one-org-per-creator limit). Return ids and let the caller ask the owning domain about the rest (ghosts, org rows). `groupService.findUserGroupsInOrg` lists the groups a user is in that hold a
  membership in the org; for several users call `findGroupIdsByUserInOrg` once rather than looping.
- **Sign-in columns** on the user's own org membership: `membershipService.recordUserLogin` (last login method and
  time) and `acceptUserInvitation` (invited to accepted, or any status to accepted when not `onlyIfInvited`). Both are
  single statements that do nothing without a membership; User Accounts' sign-in calls them, never the table.
  `listUserOrgMemberships` returns each membership's `status` and `isActive`, which sign-in reads for the invited and
  inactive checks. `recordIdentityLogin` stamps the same two columns on an identity's own membership where it lives
  (its project when project-managed, else its org); Machine Identities' login calls it, debounced on its side.
- **Invitation reads and writes** for Org Management's invitation service: `getMembersByActors` (the actors' own rows in a
  scope), `findUsersWithActiveOrgAccess` (and `findIdentitiesWithActiveOrgAccess`, the same rule for identities, used by
  Project Management's identity add), `listInvitationsDue` (the daily reminder windows) and `markInvited` (stamps
  `lastInvitedAt`). Invitations never write `memberships` any other way; the add itself goes through Organizations'
  `addUserMember`.
- **Deferred legacy writers.** These still write membership rows through DALs and take the frozen locks themselves,
  until their own domain moves:
  - User Accounts and federation: SCIM user update and replace and group delete
    (`ee/services/scim/scim-user-change-service.ts`; its user delete uses `deleteOrgMembershipsFn`) and
    `auth-signup-service.completeAccount` (accepts the invitations).
  - Products: PAM, Agent Vault, PKI application and signer member services; the PAM, Cert Manager and Secret Scanning
    project bootstraps and resolvers. Also, under their product: PAM `ee/services/pam-folder/pam-folder-service`
    (folder admin grants, folder delete) and `ee/services/pam-account/pam-account-service` (account delete); Agent
    Vault `ee/services/agent-vault-access-bundle/agent-vault-access-bundle-service` (grants, bundle delete, member
    revoke); PKI `services/pki-application/pki-application-service` create and delete; signer
    `services/signer/signer-service` create and delete.
  - Approvals: secret-access grant create and revoke. Secrets: folder grants and `remapFolderIds`.
  - Groups: `ee/services/group/group-service` delete (alert recipients, folder grants, Agent Vault values and PAM
    sessions in its transaction).
  - Groups' project rows: a removed group's members' project privileges are deleted by `membership-group` itself, after
    `projectMembershipService.within(tx).removeMembers` takes the group's row, until group membership moves here.
- **Depends only on Events** and does no permission checks: callers authorize first.
- Tests: `testing/build-access-control.ts` builds the services on `InMemoryGrantStore`, seeded through
  `testing/grant-fixture.ts`, with the writer stores on the same rows and a rollback-restoring runner; the grant,
  membership and privilege store contracts (`testing/*-store-contract.ts`) run in memory and on Postgres. Domains that
  write memberships use `FakeMembershipService`. Other domains' tests use `FakeActorGrantsService` or
  `testing/access-control-services.ts` (Postgres).
- **`accessControlInstanceCountService`** reads the instance-wide counts of groups and custom roles, and accepted users per org, for instance-level reporting. No permission check.
