# Projects domain (Projects Core)

The container every product builds on: the project row, what a project permission is, the role definitions, and the
counts License and the product meters need. Products depend on this domain; the project admin use cases (create,
delete, memberships, roles, privileges, templates, KMS settings) are Project Management's
(`platform/project-management/AGENTS.md`), which sits above the products. Add here only what a product calls.

- **Project permission:** `projectPermissionService.getProjectPermission({ actor, projectId, type? })` for checks
  every project type shares and for products whose roles are all they need (Cert Manager, Secret Scanning, KMS);
  `getProjectAccess` / `findProjectAccess` give a product the `ProjectAccess` to add its own rules to (Secrets).
  It refuses another org's project (403), a project of another type (400) and a non-member (403
  `ProjectMembershipNotFound`) with the legacy messages, and applies an assumed privilege only inside its project.
- **What roles mean is the product's.** A product whose project roles differ from the generic admin, member, viewer
  and no-access implements `TProjectRoles` and `domains.ts` passes it in `projectRoles` (PAM and Agent Vault:
  admin or member for anything else; KMS: generic plus `cryptographic-operator`). A type with none gets
  `StandardProjectRoles.generic`. Two for one type are refused at boot.
- **Which built-in roles a project type lists is not decided here.** Project Management's `ProjectProductPolicy`
  lists them (`builtInRoles`), from the rules in `genericProjectRoles`.
- **Granting an additional privilege is bounded by `ProjectPermission.assertCanGrantPrivilege`**
  (`models/project-privilege-bounds.ts`), for both privilege systems.
- **Resource permissions:** `projectResourcePermissionService.getResourcePermission({ ..., roles })` for a
  product's resources (PAM folders and accounts, certificate applications, signers), with the product's
  `TResourceRoles`: roles held on the resources together, the project-admin rules on top for a built-in project
  admin, and the legacy refusal for anyone else. A delegated OAuth token keeps only what the product's
  `oauthScopeRules` grant for its scopes, and nothing for a product without them (PAM, signers, access bundles).
- **Caching:** the project row in `ProjectCache` (fingerprint: `updatedAt` plus its deletion state) and the actor's
  grants in Access Control's cache, both read per request through `ActorContextMemo`.
- **Reads:** `findProject` and `findProjectBySlug` read a live `Project` for a caller that need not be a member;
  `getProjectBySlug`, `findProjectNames`, `listLiveProjectIds` (of these ids, the live projects in any org),
  `listOrgProjects`; the projects behind Project Management's listings
  (`listProjectsByIds`, `searchProjects`), which never check access: the caller picks the ids or checks the actor
  first. `searchProjects` flags each project `isMember`/`isDirectMember` for the given member in its own query, a
  declared read of Access Control's `memberships` and group member tables, so a search never loads an org's
  memberships; the workspace count (`countWorkspaces`) and the per-project-type user and identity counts the product
  meters bill.
- **Row writes, no rules:** `projectsService` holds the project's deletion state (`softDeleteProject`,
  `expireDeletedProject`, `findIncludingDeleted`, `listDeletedProjects`) and `within(tx)` the row writes that join a
  caller's transaction: `lockAndCountWorkspaces` (the limit check that must be atomic with the write it guards),
  `insertProject` (a chosen slug a project scheduled for deletion holds is refused, `Project.assertSlugFree`),
  `restoreProject`, `deleteProject`. Each write changes nothing and returns null when the row isn't in the state it
  starts from. When to call them, and what else happens around them, is Project Management's.
- **No product knowledge:** Projects Core never imports a product or takes one as a dependency. Folder grants are
  Secrets' and are read only in Project Management, where they bound a grant.
- **Declared exception:** it reads tables other domains own (`organizations`, Organizations; `memberships`, Access
  Control) or no domain owns yet (`users`, `identities`, `user_group_membership`, `identity_group_membership`). Those
  move behind the owning domain's service once it exists.
- Tests: model and service tests on in-memory stores (`testing/build-projects.ts`); `testing/projects-module.ts`
  builds the module on Postgres.
- **`projectsInstanceCountService`** reads the instance-wide counts of projects, by type and by org, soft-deleted included, for instance-level reporting. No permission check.
