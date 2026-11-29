# Projects domain

What a project permission is, a project's deletion, org admins' access to projects, and what License and the product
meters need about projects.

- **Project permission:** `projectPermissionService.getProjectPermission({ actor, projectId, type? })` for checks
  every project type shares and for products whose roles are all they need (Cert Manager, Secret Scanning, KMS);
  `getProjectAccess` / `findProjectAccess` give a product the `ProjectAccess` to add its own rules to (Secrets).
  It refuses another org's project (403), a project of another type (400) and a non-member (403
  `ProjectMembershipNotFound`) with the legacy messages, and applies an assumed privilege only inside its project.
- **What roles mean is the product's.** A product whose project roles differ from the generic admin, member, viewer
  and no-access implements `TProjectRoles` and `domains.ts` passes it in `projectRoles` (PAM and Agent Vault:
  admin or member for anything else; KMS: generic plus `cryptographic-operator`). A type with none gets
  `StandardProjectRoles.generic`. Two for one type are refused at boot.
- **Resource permissions:** `projectResourcePermissionService.getResourcePermission({ ..., roles })` for a
  product's resources (PAM folders and accounts, certificate applications, signers), with the product's
  `TResourceRoles`: roles held on the resources together, the project-admin rules on top for a built-in project
  admin, nothing for a delegated OAuth token, and the legacy refusal for anyone else.
- **Caching:** the project row in `ProjectCache` (fingerprint: its deletion state) and the actor's grants in Access
  Control's cache, both read per request through `ActorContextMemo`.
- **Creating a project:** legacy `projectService.createProject` keeps its transaction because template environments,
  folders and project-managed identities are still written there. It takes `PgSqlLock.CreateProject`, checks the
  plan's limit with `within(tx).lockAndCountWorkspaces`, resolves the template's members (users by username among the
  org's members, groups by slug, identities by id), then calls `within(tx).createProject`: the row (a chosen slug a
  project scheduled for deletion holds is refused, `ProjectDeletion.assertSlugFree`), the template's roles copied as
  stored, its members and the creator's admin membership, written through Access Control. Keep those locks in that
  order: the race test in `projects-transaction.integration-test.ts` fails without them.
- **Billing reads:** the workspace count (`countWorkspaces`, with `within(tx).lockAndCountWorkspaces` for project
  create and restore) and the per-project-type user and identity counts the product meters bill. `findProject`
  reads a project for a caller that need not be a member.
- **Deleting a project:** `projectLifecycleService` owns the row's deletion state. Legacy `projectService.deleteProject`,
  `restoreProject` and `permanentlyDeleteProject` keep the cross-pod `ProjectDeleteLock` and what a delete or restore
  does to other domains' rows (Cert Manager checks, cross-project sharing, honey tokens, secret caches, dynamic secret
  leases, sync and honey token limits), and call `authorizeDelete` before anything else, then `softDelete`,
  `findDeletedProject`, `within(tx).restoreProject` (inside the transaction that checks the workspace limit) or
  `expireDeletedProject`. The cleanup worker calls `within(tx).hardDeleteProject` for its last step, which removes the
  project's memberships and row and emits `ProjectDeletedEventV1` in that transaction; consume that event rather than
  adding a step to the worker. A legacy project's ghost user is deleted after that transaction commits.
- **Project memberships:** `projectMembershipService` lists an org's projects for an org admin and makes an org admin a
  project's admin (`grantAdminAccessAsOrgAdmin`, checked under the org-access locks). Telling the project's other
  admins is `TProjectAccessNotifier`, a router dependency called after the grant commits, only for a new membership.
  `PendingProjectAccessNotifier` (legacy `services/org-admin/`) stands in until In-app Notifications provides one;
  replace it before this work ships.
- **Project user, identity and group memberships:** decided by `projectMembershipService` and written through Access
  Control. Callers that still own a transaction (legacy `membership-user`, `membership-identity`, `membership-group`,
  `project-membership`, because project keys, Agent Vault values, alert recipients and approval policies sit in it)
  call `assertRolesAllowed` before resolving who they add, then `authorizeAdd`, `authorizeUpdate` or
  `authorizeRemoval`, and apply the result with `within(tx)`. The service resolves the actor's permission itself
  through Projects' folder-grant registration (below). Pass the checks only the actor's owner can make as callbacks
  (`beforeRoleRules`, `checkTargets`, `checkTarget`), which run where legacy ran them so refusals keep their order and
  return the fields the privilege boundary matches on (`userEmail`, `identityId`, `groupName`). Product role rules
  (PAM and Agent Vault: one role, admin or member) and the must-keep-an-admin rule live on `ProjectMemberRules`; a
  removal that skips authorization asks `within(tx).retainAdminFor(projectId)` for the rule.
- **Routers:** `router/` serves `/api/v1/organization-admin/projects*` and `GET /api/v1/projects/deleted`, with deps typed
  in `router/types.ts` and audit events mapped onto the catalog at the mount site (`server/routes/v1/index.ts`).
- **Declared exception:** it reads tables no domain owns yet (`organizations`, `projects`, `memberships`, `users`, `groups`,
  `identities`, `user_group_membership`, `identity_group_membership`). Those move behind the owning domain's service
  once it exists.
- **EE (`ee/module.ts`, `ProjectsEeModule`):** project templates (`projectTemplateService`) and the project's own
  encryption key (`projectEncryptionService`). Template rules live on the `ProjectTemplate` model; a template and its
  members are written in one domain transaction. Project create applies a template through
  `projectTemplateService.getTemplateByName`, which also returns the roles as stored (`packedRoles`) to copy. The
  project KMS key and its backup go through KMS Core; backups need `PlanFeature.ExternalKms`. Their routers mount from
  `server/routes/v1/projects-ee-routers.ts`, which maps `ProjectsEeAuditEvent` and `ProjectsEeTelemetryEvent` onto the
  catalogs. The template store also reads `users`, `groups` and `identities` to resolve the members a template names,
  under the declared exception above.
- **Additional privileges (`projectPrivilegeService`, EE):** who may give, change, read and take a project user's or
  identity's additional privileges; Access Control's `privilegeService` stores them. Only projects with
  `isLegacyAdditionalPrivilegesEnabled` accept new ones. Every check reads the project permission folder grants add to,
  which Secrets resolves: Secrets is built after Projects, so `createDomains` hands its `secretsPermissionService` to
  `ProjectsModule.registerFolderGrantPermissions`, and `projects.start()` (called in `server/app.ts`) refuses to run
  without it. `ProjectsModule.folderGrantPermissions` is that registration; the member and privilege services both read
  it, and `ProjectsEeModule` takes it as a dep. Never take Secrets as a constructor dependency or import it here. The grant bounds
  (`privilege-bounds.ts`) are the legacy ones, new and old privilege systems. The user and v2 identity routers mount from
  `server/routes/v1/projects-ee-routers.ts` and `server/routes/v2/index.ts`; the deprecated v1 identity router stays in
  `ee/routes/v1/identity-project-additional-privilege-router.ts`, taking the service as a dep, because one refusal there
  answers 401, which a domain error can't express. `ProjectPrivilegeLookupStore` reads `projects`, `users` and
  `identities` under the declared exception above.
- **Built-in roles for display** (`getPredefinedProjectRoles`): the name, slug and rules of each built-in role a project
  type offers. The legacy `getPredefinedRoles` re-exports it.
- **Project roles (`projectRoleService`):** who may manage a project's custom roles (`ProjectPermissionSub.Role`),
  the plan's RBAC, and the built-in roles the project's type lists first; Access Control's `roleService` stores them.
  The v1 routes and the deprecated `/api/v1/workspace/:projectSlug` and `/api/v2/workspace` ones are Projects' EE
  routers (`ee/router/*project-role*`), mounted from `server/routes/v1/projects-ee-routers.ts`; Cert Manager's role
  routes take the service from their mount site. `GET /api/v1/projects/:projectId/permissions` stays in the legacy
  role service: for an assumed privilege it returns the user's name and email or the identity's name, which belong to
  User Accounts and Machine Identities. The project group membership routes stay legacy too, because
  `membership-group` runs approval-policy checks, resource and folder-grant cleanup, alert recipients and PAM
  termination inside their transaction.
- **Still legacy reads:** `GET /api/v1/projects` and `/:projectId` (`/slug/:slug`) join Secrets' environments and
  check its folder-grant permission, so they stay in `projectService`; `/search` and `/accessible-with-sub-orgs` are
  not moved yet.
- Tests: model and service tests on in-memory stores; `testing/projects-module.ts` builds the module on Postgres;
  `ee/testing/project-template-store-contract.ts` runs on the in-memory store and on Postgres.
