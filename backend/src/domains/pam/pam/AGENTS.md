# PAM domain

Holds the `pam_identities` usage counter, the PAM roles and permission, and (in `ee/`) what PAM hands Audit Log
Storage, for now. More moves in later.

- Counts through Projects (`projectsService.countProjectIdentities`), which owns the
  membership queries.
- **Declared exception:** `PamAccountStore` (`ee/`) reads `pam_accounts`, which legacy PAM code still writes, for the
  accounts in the folders an actor audits.
- **Counts:** `PamInstanceCountService` (instance-wide totals) and `PamOrgUsageService` (usage per root org) are in
  `ee/`. **Declared exception:** their stores read `pam_resources`, `pam_accounts`, `pam_account_templates` and
  `pam_sessions` (legacy PAM) and `projects` and `organizations` (other domains).
- **Audit logs (`PamEeModule`):** `PamAuditLogScopeService` scopes a PAM project's logs to the folders and accounts the actor
  holds `ViewAuditLogs` on (a folder grant covers its accounts) plus, for the product admin, the logs of neither.
  `PamStreamActivityPolicyService` lets only the product admin of the org's newest live PAM project route session activity
  to a stream, and decides what a stream receives of it.
- **`PamSessionActivityEvent` wraps its record** instead of one field per property: it is the stream payload stored
  in the outbox and sent to SIEMs, so an event a stream receives unchanged goes out exactly as stored. Its ids and the
  record's fields are frozen: the outbox dedups on the id and customers' SIEM rules read the fields.
- **Project roles** (`PamProjectRoles`, which `domains.ts` passes to Projects in `projectRoles`): the built-in
  `admin` is the product admin with the full project admin rules; every other slug, a custom role included, is a
  member with directory reads only. What a member may do comes from folder and account roles, never project roles.
- **Every folder and account check** calls `pamPermissionService.getPamPermission`. Projects builds it
  (`getResourcePermission`) from the actor's roles on the folder and then the account, counted together, so a folder
  role reaches every account in the folder. Roles are `admin`, `operator`, `connector` and `auditor`
  (`PamFolderRoles`, `PamAccountRoles`); any other slug, `custom` included, is `PamRoleInvalid`.
- **The product admin gets nothing** on a folder or account it holds no role on (`projectAdminRules()` is empty), but
  is not refused: `isProjectAdmin` on the result is how callers tell. Anyone else with no role is refused, naming
  the last resource checked.
