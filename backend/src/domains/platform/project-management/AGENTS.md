# Project Management domain

The project admin plane: what only routes, workers and legacy orchestrators call, never a product. Creating,
deleting and restoring projects, project memberships, project roles, additional privileges, project templates and the
project's own KMS key. It sits above the products in `createDomains`, so it may depend on them; Projects Core
(`platform/projects/AGENTS.md`) is the container below the products. Something a product needs goes to Projects Core.

- **Products never import it, nor does any other domain.** Lint (`.oxlintrc.json`) refuses
  `@app/domains/platform/project-management/**` anywhere under `src/domains` except `domains.ts`; only legacy code,
  routes and `domains.ts` reach it. Its own files import each other relatively.
- **It owns no tables in CE.** Every write goes through Projects Core's `projectsService.within(tx)`, Access
  Control's `membershipService.within(tx)` and the event emitter. Its own `TransactionRunner` only opens the
  transactions those join (`grantAdminAccessAsOrgAdmin`); keep every joined surface to bound stores, with plan,
  template and permission reads before the transaction. EE owns the project template tables.
- **Creating a project:** legacy `projectService.createProject` keeps its transaction because template environments,
  folders and project-managed identities are still written there. It takes `PgSqlLock.CreateProject`, checks the
  plan's limit with Projects Core's `within(tx).lockAndCountWorkspaces`, resolves the template's members (users by
  username among the org's members, groups by slug, identities by id), then calls
  `projectManagementService.within(tx).createProject`: the row through Projects Core, the template's roles copied as
  stored, its members and the creator's admin membership through Access Control. Keep those locks in that order: the
  race test in `ce/services/projects/service.integration-test.ts` fails without them.
- **Deleting a project:** `projectManagementService` decides; Projects Core writes the row. Legacy
  `projectService.deleteProject`, `restoreProject` and `permanentlyDeleteProject` keep the cross-pod
  `ProjectDeleteLock` and what a delete or restore does to other domains' rows (Cert Manager checks, cross-project
  sharing, honey tokens, secret caches, dynamic secret leases, sync and honey token limits), and call `authorizeDelete`
  before anything else, then `softDelete`, `findDeletedProject`, `within(tx).restoreProject` (inside the transaction
  that checks the workspace limit) or `expireDeletedProject`. The cleanup worker calls `within(tx).hardDeleteProject`
  for its last step, which removes the project's memberships and row and emits `ProjectDeletedEventV1` in that
  transaction; consume that event rather than adding a step to the worker. A legacy project's ghost user is deleted
  after that transaction commits.
- **Org admins and projects:** `projectMembershipService` lists an org's projects for an org admin and makes an org
  admin a project's admin (`grantAdminAccessAsOrgAdmin`, checked under the org-access locks). Telling the project's
  other admins is `TProjectAccessNotifier`, a router dependency called after the grant commits, only for a new
  membership. `projectAccessNotifierFactory` (`services/org-admin/project-access-notifier.ts`) implements it at the
  top level: the in-app notification goes through the In-app Notifications domain, the email through legacy SMTP.
- **Project user, identity and group memberships:** decided by `projectMembershipService` and written through Access
  Control. Callers that still own a transaction (legacy `membership-user`, `membership-identity` (removal only), `membership-group`,
  `project-membership`, because project keys, Agent Vault values, alert recipients and approval policies sit in it)
  call `assertRolesAllowed` before resolving who they add, then `authorizeAdd`, `authorizeUpdate` or
  `authorizeRemoval` (`authorizeRemovals` for several members in one request), and apply the result with `within(tx)`. The service resolves the actor's permission itself
  through `secretsPermissionService.getProjectPermissionWithFolderGrants`, because folder grants count in the
  privilege boundary. Pass the checks only the actor's owner can make as callbacks
  (`beforeRoleRules`, `checkTargets`, `checkTarget`, `resolveTargets`). Where each runs fixes the order of refusals, which is API
  contract, and they return the fields the privilege boundary matches on (`TProjectMemberTargetFields`). `checkTargets`
  also names each member it checked, and the addition `authorizeAdd` returns carries them, so `addMembers` writes
  exactly the members that were authorized.
  Product role rules (PAM and Agent Vault: one role, admin or member) and the must-keep-an-admin rule live on
  `ProjectMemberRules`; a removal nobody authorizes (a member leaving) passes `ProjectMemberRules.retainAdminIn(project)`
  to `removeMembers` itself.
- **Identity project memberships (`identityProjectMembershipService`, ce):** add, update roles, get, list and
  available identities under `/api/v1/projects/:projectId/memberships` (`ce/router/project-identity-membership-router.ts`,
  mounted before the legacy router that keeps DELETE, the permissions audit and folder access), plus the deprecated v1
  and v2 project identity routes and Cert Manager's identities router, which take the service at mount. A
  project-managed identity can't join another project, and an org identity needs active org access (Access Control's
  `findIdentitiesWithActiveOrgAccess`) before the privilege boundary. After an add it meters `SecretIdentities` and
  `PamIdentities` and bumps Secrets' folder access roster version through `FolderAccessRosterCache`
  (`ce/data-access/folder-access-roster-cache.ts`), whose `KeyStorePrefixes.ProjectFolderAccessRosterVersion` key and
  TTL are frozen: pods of the previous release read it. `ProjectIdentityOrderBy` lives here. Its listings page in
  memory through `ProjectIdentityListing` (`listing.ts`), under the rules in Org Management's identity listings.
- **Project roles (`projectRoleService`):** who may manage a project's custom roles (`ProjectPermissionSub.Role`),
  the plan's RBAC, and the built-in roles the project's type lists first; Access Control's `roleService` stores them.
  The v1 routes and the deprecated `/api/v1/workspace/:projectSlug` and `/api/v2/workspace` ones are EE routers
  (`ee/router/*project-role*`), mounted from `server/routes/v1/projects-ee-routers.ts`; Cert Manager's role routes
  take the service from their mount site.
- **Project reads (`projectManagementService`):** `GET /api/v1/projects`, `/:projectId`, `/slug/:slug`, `POST /search`
  and `GET /accessible-with-sub-orgs`. The page of projects an actor reaches comes from Access Control
  (`membershipService.pageReachableProjects`, which cuts the page in SQL, and `findOrgsWithActiveMembership` for
  sub-orgs); the page's rows from Projects Core (`listProjectsByIds`, `findProject`, `findProjectBySlug`,
  `searchProjects`, whose membership flags are computed in its query); environments and deleted environments from
  Secrets (`secretsEnvironmentService`, a constructor dependency), and roles, read only for the page's projects. Get
  checks access with Projects Core's `getProjectAccess`, or Secrets' permission for a service token, whose access is
  its scopes. The deprecated `/api/v1/workspace` and `/api/v2/workspace/:slug` reads and the MCP
  `secrets-management.list-projects` tool reach it through `server.services.projectManagement`.
- **Routers:** `ce/router/project-router.ts` serves the project reads and `GET /api/v1/projects/deleted`;
  `org-admin-project-router.ts` serves `/api/v1/organization-admin/projects*`. Deps are typed beside them; audit logs go
  through the Audit Log domain's `auditLogRecorderService`, called directly in each route on `req.actor`.
- **EE (`ee/module.ts`, `ProjectManagementEeModule`):** project templates (`projectTemplateService`) and the project's
  own encryption key (`projectEncryptionService`). Template rules live on the `ProjectTemplate` model; a template and
  its members are written in one domain transaction. Project create applies a template through
  `projectTemplateService.getTemplateByName`, which also returns the roles as stored (`packedRoles`) to copy.
  `project_templates` also holds v2 templates (`version = 2`), which legacy `ee/services/project-template-v2` reads
  and writes until it moves into this domain: keep every `ProjectTemplateStore` read and write filtered to
  `version = 1` so the v1 API never returns or changes a v2 template, but check names (`isNameTaken`) and the plan's
  template cap across both versions, since they are listed together and share the cap. What a v2 template created in
  a project (environments, custom roles, memberships, project-managed identities) is read-only there for every
  actor: `projectRoleService`, `authorizeUpdate` / `authorizeRemoval` / `authorizeRemovals`, Machine Identities'
  `ProjectIdentityService` and legacy `project-env-service` call `TTemplateManagedResources.assertNotManaged` before
  changing one. A new path that changes or removes one of these from a project calls it too; cascades (a member
  leaving, org removal, project delete) and the org admin grant deliberately don't. The
  project KMS key and its backup go through KMS Core; backups need `PlanFeature.ExternalKms`. Their routers mount from
  `server/routes/v1/projects-ee-routers.ts`, which passes the audit log recorder and a `TTelemetryRecorder`
  (`domains/lib/telemetry`); routes send `PostHogEventTypes` directly. The template store also reads `users`,
  `groups` and `identities` to resolve the members a template names and join their names into its member listing, so
  it keeps its own existence check on `identities` rather than a second round trip to Machine Identities.
- **Additional privileges (`projectPrivilegeService`, EE):** who may give, change, read and take a project user's or
  identity's additional privileges; Access Control's `privilegeService` stores them. Only projects with
  `isLegacyAdditionalPrivilegesEnabled` accept new ones. The grant check reads the actor's and the target's
  permission with folder grants (`getProjectPermissionWithFolderGrants`), since the old system bounds by everything
  either holds. The grant bounds (`ProjectPermission.assertCanGrantPrivilege` in Projects Core) cover both the new and the old privilege system. The user and v2 identity
  routers mount from `server/routes/v1/projects-ee-routers.ts` and `server/routes/v2/index.ts`; the deprecated v1
  identity router stays in `ee/routes/v1/identity-project-additional-privilege-router.ts`, taking the service as a
  dep, because one refusal there answers 401, which a domain error can't express. `ProjectPrivilegeLookupStore` reads
  `users` as a declared exception until User Accounts exposes them; identity names come from Machine Identities'
  `identityService.findById`, and project lookups go through Projects Core's `projectsService`.
- **Per-product rules come from `ProjectProductPolicy` (`ce/models/project-product-policies.ts`):** one instance per
  `ProjectType` in `ProjectProductPolicy.byType` (compile-checked, so a new type must declare its rules), read through
  `ProjectProductPolicy.forType(type)`. It holds what sets a product's projects
  apart (create, update and delete refusals, which types take templates and whether those carry environments, one per
  org, default environments, the plan's project limit and the projects-per-org cap,
  admin/member-only roles and the must-keep-an-admin rule, paid temporary access, the grace period, and the built-in
  roles a project lists, `builtInRoles`), with the refusal messages, which are API contract. Callers ask it
  (`assertCanCreate`, `assertSupportsTemplates`, `assertTemplateEnvironments`, `assertCanUpdate`, `assertUpdatableBy`,
  `assertCanDelete`, `assertAllowsRoles`,
  `retainAdminIn`); its rules are private, so never branch on `project.type` or on a refusal string here or in
  legacy callers (`project-service`, `membership-fns`, `identity-v2`): add a method instead. A rule that needs a
  query (Cert Manager's last or active project) stays a normal check.
- **Folder grants are read only where they bound a grant:** `projectPermissionsService` (EE,
  `GET /api/v1/projects/:projectId/permissions`, for the frontend), and `projectMembershipService` and
  `projectPrivilegeService`, because under the old privilege system a member or privilege change is bounded by
  everything the actor and target hold, folder grants included. Folder roles only touch secret subjects, so role
  checks use Projects Core's `getProjectPermission`.
- **Still legacy:** the project group membership routes stay legacy because `membership-group` runs
  approval-policy checks, resource and folder-grant cleanup, alert recipients and PAM termination inside their
  transaction.
- Tests: service tests on in-memory stores (`ce/testing/build-project-management.ts`, on top of Projects Core's
  `buildProjects`); `ce/testing/project-management-module.ts` builds Projects Core and this module on Postgres;
  `ee/testing/*-contract.ts` run on the in-memory stores and on Postgres.
