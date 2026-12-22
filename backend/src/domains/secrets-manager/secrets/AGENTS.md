# Secrets domain

Holds Secret Manager's permissions, its environment reads, the `secret_identities` usage counter and a project's chat
settings for now; it grows as Secret Manager moves into domains.

- **Every Secret Manager check goes through `secretsPermissionService.getSecretsPermission({ actor, projectId })`**,
  never `projectPermissionService.getProjectPermission`: folder grants and service tokens live only here. It takes
  the actor's `ProjectAccess` from Projects (`getProjectAccess` with `type: ProjectType.SecretManager`) and layers the
  folder grants over its role rules with `access.toPermission({ overrides: folderGrants.rules() })`, so a folder grant
  decides at its folder whatever the roles say there.
- **Folder grants** are `additional_privileges` rows with a `folderId` and a folder role, read through Access Control
  (`listFolderGrants`, `listProjectFolderGrants`) and placed at their folder's environment and exact path (not below
  it). They never apply to a built-in admin (a custom role slugged `admin` is not one), a grant whose folder is gone
  grants nothing, and an unknown folder role fails the check (`FolderRoleInvalid`) only when its rules are built.
  `FolderGrants.rules()` puts every grant's deny block before every allow block; keep that order, or one grant undoes
  another's allow at the same folder.
- **The folder rules** are in `models/permissions/folder-roles.ts`.
  A new action on a subject with a `secretPath` condition goes into `FOLDER_SCOPED_DENY_RULES`, or folder grants stop
  resetting it at their folder; `models/folder-grants.test.ts` fails until it does.
- **Cache:** an actor's folder grants are cached (`FolderGrantCache`) behind the actor's grants fingerprint plus the
  project's folder version, the Postgres counter `project-folder-permission-version:<projectId>`. Anything that changes a folder grant or moves, renames or deletes a folder or an
  environment must call `secretsPermissionService.within(tx).invalidateFolderGrants({ projectIds })` in its
  transaction (legacy code passes `sealKnexTransaction(trx)`), or `invalidateFolderGrants` when it has none, or
  readers keep the old paths for up to ten minutes.
- **The secret read cache** (`secret-manager:*` keys) is still written by the legacy secrets DAL through
  `KeyStorePrefixes`; the domain owns clearing it (`secretsCacheService.clearAll`, `data-access/secrets-read-cache.ts`),
  which the admin console calls. Code outside this domain never deletes those keys by pattern.
- **A cache of answers built on the permission** (the secret list ETag) keys on
  `secretsPermissionService.getPermissionCacheFingerprint`, which reads the grant and folder grant caches' markers,
  never on `getPermissionFingerprint`, or a newer fingerprint gets paired with an answer built from older cached grants.
- **Read checks:** use `SecretReadAccess.can`, `.assert` and `.assertMove` with the permission, which accept the
  combined `DescribeAndReadValue` action where Read Value or Describe Secret is asked, and refuse with the requested
  action named.
- **Environment reads (`secretsEnvironmentService`):** a project's live environments in position order and those
  waiting out their deletion grace period with who deleted them. Reads only, no access check: Project Management's
  project reads call it after checking the actor.
- **Declared read-only exceptions** (no domain owns these tables yet; move each read to its owner when one exists):
  `secret_folders` and `project_environments` (`FolderLocationStore`, `EnvironmentStore`), `service_tokens`
  (`ServiceTokenStore`), `users` and `identities` names (`MemberNameStore`, and `EnvironmentStore` for who deleted an
  environment). A project read for a caller that need not be a member (a
  service token's project, member listings, audits) goes through `projectsService.findProject`.
- The usage counter counts through Projects (`countProjectIdentities`), which owns the membership queries.
- Tests build the service with `testing/build-secrets-permission.ts`; other code's tests use
  `FakeSecretsPermissionService`.

## Project chat settings

A project's Slack and Microsoft Teams settings (`project_slack_configs`, `project_microsoft_teams_configs`) and the
posting of Secret Manager events to them. Workflow Integrations owns the installs and the posting; this domain owns
which events go to which channels of a project.

- `ProjectChatConfigService` (`get`, `update`, `delete`) backs the project routers' workflow-integration routes through
  `projectService`, which keeps their response shapes. It checks Settings read, edit and delete on the project through
  `projectPermissionService.getProjectPermission` with no project type, as the legacy code did: this is the one
  exception to the rule above, since a project's Settings are shared by every project type. It looks integrations up
  with `workflowIntegrationService.findById`, not `findInOrg`, to keep the legacy contract: a missing id is a 404, and
  another org's integration is a 403 "not in the same organization".
- `SlackProjectChatConfig` and `MicrosoftTeamsProjectChatConfig` hold the channel rules (the 20 channel limit, Teams
  needing channels for an enabled event) and `channelsFor(SecretsChatEvent)`, which answers null when the event is
  off or has no channels. Slack channels stay the sanitized ", "-joined string. Teams has no sync error channel.
- `SecretsChatNotificationService.notify` is what legacy code calls (`secretsChatNotificationService`): it renders the
  four notifications in `services/chat-notification/` (`slack-message.ts`, `teams-message.ts`) and posts through
  `chatDeliveryService`. It never throws. A new Secret Manager notification adds a member to `TSecretsChatNotification`,
  an arm in both renderers (return null for Teams when it has none) and a mapping to a `SecretsChatEvent`.
- Tests that need Slack or Teams integration rows on Postgres use `testing/seed-workflow-integrations.ts`, which
  installs them through Workflow Integrations' own services.
