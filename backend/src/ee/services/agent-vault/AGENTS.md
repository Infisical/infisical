# Agent Vault backend

Read this before touching any `agent-vault-*` service or router. It holds only what the code does not say on
its own: the invariants that are easy to break and the decisions that are settled. Add a line when a reader
would get something wrong from the code alone; cut anything the code already states.

**Thesis.** An agent runs holding no credentials. Its HTTP traffic goes through a proxy we control, which
attaches the real credential on the way out. What an agent may reach lives in a **session** row on our side,
never in anything the agent holds.

| Noun              | What it is                                                                                                                         |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| **Access bundle** | A named set of the project's services and skills. The unit you grant                                                               |
| **Service**       | One host pattern set (or database or SSH server) plus its credential, defined once per project and linked to any number of bundles |
| **Session**       | One actor, one of their bundles, services of its own, or both, and an expiry. A minted `agv_` token _is_ the session; an MCP session (`source = app`) is found by the app's sign-in instead |
| **Proxy**         | One egress identity and its CA. Any number of processes can run it from its proxy token                                            |
| **MCP gateway**   | A row with `type = 'mcp-gateway'`: serves MCP to apps that sign in, `self-hosted` (the CLI at a public URL) or `managed` (served by the API). No CA (see MCP gateways) |

```
agent-vault/                 shared: enums, host grammar, conflict detection, reachability
agent-vault-access-bundle/   bundles, services, credential encryption, grants
agent-vault-variable/        global and personal variables, OAuth variables, and the reads behind Used By
agent-vault-member/          project membership (list, add, role, remove)
agent-vault-delegation/      which users a machine identity may start sessions on behalf of
agent-vault-personal-value/  each actor's own values for the fields a service leaves to members
agent-vault-skill/           the skill library, versions, bundle links, file validation and hashing
agent-vault-hook/            saved hooks (CRUD, usedBy), the service hook grammar and narrowing checks
agent-vault-session/         mint, revoke, list, get, edit label and metadata
agent-vault-proxy/           create/rotate (proxy token + CA), bootstrap, heartbeat, resolve, credential refresh, session skills
agent-vault-oauth/           OAuth sign-ins for services and OAuth variables: discovery, registration, authorizations, refresh
agent-vault-session-log/     storage settings, chunk ingest, playback
agent-vault-mcp-gateway/     MCP gateway admin: list, create, update (public URL under the org lock), rotate, revoke, delete
agent-vault-mcp-endpoint/    MCP gateways' sign-in: public URL rules, the approval page API, the OAuth resource provider
agent-vault-allowed-apps/    which apps members may connect to a project through its MCP gateways, and revoking the rest
agent-vault-managed-mcp-gateway/  the managed MCP gateway: route, brokering, hooks, masking, session log buffer, usage
agent-vault-llm-usage/       LLM token usage from chunk uploads, the list price table and the estimate
agent-vault-project/         project resolver: projectId lookup and the temporary fallback
```

Routes: `ee/routes/v1/agent-vault-routers/`, prefix `/api/v1/agent-vault`, except the managed MCP gateway's two
routers, which sit beside its service in `agent-vault-managed-mcp-gateway/` because they are their own plugin outside
`/api/v1` (see Managed MCP gateway). CLI: `packages/cmd/agent_vault*.go`
and `packages/agentvault/` in the CLI repo. Frontend: `frontend/src/pages/agent-vault/`,
`frontend/src/hooks/api/agentVault/`, `frontend/src/components/agent-vault/`.

## The project

- Agent Vault projects are ordinary user-created projects (`POST /api/v1/projects` with `type: agent-vault`), one
  per agentic system or team, each with its own admins and members, bundles, services, variables, skills, sessions,
  proxies and session log settings. Create forces no default environments and refuses any template but the default.
  The creator becomes admin. Rename and delete go through the generic project routes.
- Nothing creates a project at org or sub-org creation, and there is no lazy bootstrap. Signup creates
  `My first project` when the user picks Agent Vault; a migration renamed every existing project from `Agent Vault`
  to `My first project` (slug kept).
- There is no limit on how many Agent Vault projects an org holds. The projects stay out of the workspace count
  (`UNCOUNTED_WORKSPACE_TYPES` in `domains/platform/projects/ce/data-access/project-store.ts`);
  break the exclusion and every org loses a workspace slot.
- Each handler resolves its project after zod validation: `resolveRequestedProjectId(req, projectId, "query" | "body")`
  (`ee/routes/v1/agent-vault-routers/agent-vault-router-fns.ts`) for lists, creates, project-level routes and lookups
  by name, and `agentVaultProjectResolver.resolveFrom{AccessBundle,Service,Skill,Hook,Proxy,Session,Variable,Authorization}` for
  by-id routes, which take the project from the row and check the caller's membership in it. A project that is missing,
  soft-deleted, of another type or in another org is a 404 that echoes only the sent id. On a by-id route, a row in a
  project the caller isn't a member of is the row's own 404 (the resolver maps `ProjectMembershipNotFound`), never
  the permission service's 403, which would confirm the id exists. Pass the resolved id after
  any spread of `req.body` or `req.query`, never the raw value. A `projectId` sent in the place the route does not
  read is a 400 rather than silently falling back: body routes check the raw query string, and query routes check a
  flag that the one `preValidation` hook in `registerAgentVaultRouters` sets before zod strips the body. Both go with
  the fallback.
- A request without `projectId` falls back only to the org's original Agent Vault project
  (`projects.isAgentVaultOriginal`, set by migration on the project old clients used, the newest live one at the
  time), never to a project created since, and is a 400 when the org has none. The fallback is undocumented, logged
  at info for each use, and goes after 2027-01-04 together with the column.
- Org admins enter a project they aren't in through Join as Admin, which is audited and emails the project's
  admins. Nothing joins them silently.
- Every removal outside Agent Vault's own members route (leaving, the generic project membership routes, a group's
  removal, org exit) clears personal values through `applicationMembershipCleanupService`, which deletes the
  actor's grants and then runs `clearPersonalValuesInProjects`: it looks up the projects where these actors saved a
  value (`agentVaultPersonalValueDAL.findProjectIdsWithValues`) and runs `clearPersonalValuesAfterRevoke` in only
  those, sorted, so org exit doesn't lock every Agent Vault project in the org. Callers run it after the project
  membership delete, since the clear keeps values for anyone still an admin.
- Leaving a group (any route: the group member routes, SCIM, the SAML, OIDC, LDAP and GitHub syncs) clears
  personal values after commit, in the `group-exit-agent-vault-cleanup` consumer
  (`ee/services/group-membership-cleanup/`), which keeps the values of anyone who still holds the service through
  some bundle. Deleting a group (`deleteOwnedGroup`) still runs `clearPersonalValuesInProjects` over the group's
  projects after the group rows are deleted, in the same transaction. Org exit deletes the actor's rows in the org's
  groups before `revokeActorsInOrgs`, so the clear it runs sees them out of those groups.
- Invites into an Agent Vault project, at signup and from the org's Members page, go through Agent Vault's member
  service (`addProductMembers`), so they get its audit event and telemetry.
- The traffic policy defaults to any-host (formerly Allow), in the DB default, the service and the dialog.
  Deliberate: the product brokers credentials, it is not an egress firewall, and under service-hosts the
  quickstart's agent could reach neither Anthropic nor npm until a bypass list exists. Settled with the
  product owner; service-hosts is documented as the hardening step.
- Wherever code branches on `ProjectType.PAM` for roles, check whether Agent Vault needs the same: the
  admin-or-member predefined roles filter, `AuditLogStreamProduct`. Agent Vault has no identity meter; it bills
  per brokered request (see Billing).

## Billing

Read `src/domains/agent-vault/agent-vault/AGENTS.md`, which owns the free tier, the access rule and usage.

- **Only brokering is gated, at the free limit on Infisical Cloud.** Which proxy calls check it, and which never do,
  is in `src/domains/agent-vault/agent-vault/AGENTS.md`. This is the one written exception to the license rule in
  `backend/CODE_QUALITY.md`.
- **Free-usage emails and events** (75% and the limit) come only from `agentVaultFreeUsageNoticeService`, fed by
  the usage route; see the domain's AGENTS.md.
- **The refusal is a `RuleViolationError` named `AgentVaultFreeLimitReached`.** The CLI keys on that name, so
  keep it.
- **Usage arrives from the proxy, never from session stats**: `POST /api/v1/agent-vault/proxy/usage` (proxy token)
  with `{ reportId, endedAt, brokered }`. It isn't gated, so the last minute before the limit is still counted and
  reported. A resent report keeps its `reportId` and `endedAt`, which the free count and the License Server dedupe
  on.

## Permissions

- **Every gate checks a CASL action, never the role.** The actions that stand in for what used to be role checks:
  `read-any`, `edit-any` and `revoke-any` on sessions (other actors' sessions and their session logs; plain `read`,
  `edit` and `revoke` reach only your own), `create-with-inline-services` on sessions, the `agent-vault-variables`
  subject (global variables), the project's `Settings` subject (session log settings and allowed apps, `read` to view and
  `edit` to change), `edit` on proxies (the proxy list carries a proxy's settings only for it), `manage-members` on access bundles
  (grants on bundles, services and skills, and what a delegation's subjects are missing), and `create`, `edit` and `delete` on members, groups or identities, for only the
  kinds a membership change names. Typing a global variable reference into a service or an MCP tool load also takes
  `read-value` on `agent-vault-variables`, checked before the key lookup so a missing key can't be told apart.
- **Giving, changing or removing a member's role is bounded like Secrets Management's membership routes**
  (`assertRoleBoundary` in the membership service): `assign-role` on that kind of member, and on the legacy privilege
  system every permission of each role involved. The change actions alone would let a role that only manages
  identities add or promote an admin.
- **Only the admin rule set holds them.** In an Agent Vault project any role but admin resolves to the member set,
  custom roles and additional privileges included, so `buildAgentVaultProjectAdminPermissionRules` is the one place an
  action is granted. A new role is a new rule set, not a new branch in a service.
- **`create-with-inline-skills` on sessions is the one session action both rule sets hold.** A skill sent with a session
  carries instructions, not credentials or hosts, so any member may send one; it is still an action so a later role
  can be denied it, and the skills fetch checks it like resolve checks `create-with-inline-services`.
- **Reaching every bundle without a grant is the one rule that follows the role** (see below), because queries lock and
  read the role rows that confer it.
- Keep each refusal's error type when a gate changes: an id you may not act on stays a 404.

## Grants and reachability

- A grant is a `memberships` row (`scope = resource`, `scopeResourceId = <id>`) on an access bundle, a service or a
  skill (`scopeResourceType` `agent-vault-access-bundle`, `agent-vault-service` or `agent-vault-skill`), with one
  `membership_roles` row, slug `consumer`. The slug is a label; access is decided in SQL, not CASL. Because it is the
  platform's table, the platform reaps grants on project removal, org removal, SCIM and every FK cascade. Do not add
  an Agent Vault reaper. Agent Vault's own members route (`revokeProductMembers`) deletes a removed actor's grants of
  each type in `AGENT_VAULT_GRANT_RESOURCE_TYPES` (the Agent Vault domain's `ce/module.ts`), which reach reads too, so
  add a new grantable type there, or a member removed from the project keeps its grants and its personal values.
- **A service or skill is reached through a bundle that holds it or a grant on it**, and every path that decides
  what someone reaches reads both: the lists and reads, mint's listed names, resolve and the skills fetch, personal
  values, OAuth sign-ins, hooks' Used By, variables and delegations. Reach is `TAgentVaultReach` (`accessBundleIds`,
  `grantedServiceIds`, `grantedSkillIds`, all null for a role that reaches everything); turn it into ids with
  `serviceIdsReachedThrough` or `skillIdsReachedThrough` (`agent-vault-permission.ts`), never from `accessBundleIds`
  alone, or a direct grant silently stops counting. A session's bundle and a bundle's overrides stay bundle-only.
- **Every grant write goes through `agentVaultGrantFnsFactory`** (`agent-vault-grant/agent-vault-grant-fns.ts`):
  `addGrants` and `revokeGrants` take the resource's row lock, dedupe under it, refuse an actor outside the project,
  and name actors for the audit log. Bundle grants are `/access-bundles/:id/members`; service and skill grants are
  `/services/:id/members` and `/skills/:id/members` (`agentVaultGrantService`, routes registered by
  `registerAgentVaultGrantEndpoints`). All of them take `manage-members` on access bundles; there is no separate action.
- `scopeResourceId` has no FK, so deleting a bundle, a service or a skill deletes its grants itself, in its own
  transaction under the resource's row lock, and a grant takes that same lock before inserting. Every path takes these
  rows in one order, bundle, services, grants, values, and a new one must too: the bundle delete locks the bundle row
  and then its services before deleting the grants and then the bundle, whose cascade takes only the links, then
  clears the values of grantees who no longer reach those services. A personal values save takes its service and then
  the caller's grants, and a removal deletes grants before values, so a delete that reached the grants before the
  services would deadlock with a save.
- Granting is batch: one POST carries `{ userIds, machineIdentityIds, groupIds }`. The resource's row lock is what
  makes the dedupe read inside it authoritative, so an actor who already holds the grant is returned in
  `skipped` rather than erroring; the unique index is only the backstop.
- Member responses, for bundles and for the product, are the actor itself, flat (`type`, the actor's `id`,
  its profile) plus what the membership adds (`role`, `addedAt`, `grantedAt`). There is no membership id:
  every write names a member by its actor, so the id a client reads is the one it sends back.
- Audit events name actors through `agent-vault-actor-name-fns.ts`. Resolve names before the write, so a
  failed lookup can't leave a committed change unaudited, and attach a name only to an actor already proven
  to be in the org: the lookup isn't org-scoped.
- Reachability has one implementation, `accessBundlePermissionService.getAccessBundlePermission` (and
  `getGrantedAccessBundlePermission`, `intersectReach`), and mint,
  member-facing reads and resolve all call it. A group's grants count only while the group confers a live role.
  Write no group-expansion SQL here. To check an actor other than the request's (a session's owner, an on-behalf-of
  user, a member a delegation covers), build its context with `agentVaultActorContext`, never by hand.
- Reachability is a service-layer filter (`whereIn` on ids, `null` for a role that reaches every bundle), not a CASL
  condition: conditions can interpolate only `identity.id`, `username` and `metadata`.
- **The roles that reach every bundle are `AGENT_VAULT_ROLES_REACHING_EVERY_BUNDLE`** (admin alone), checked through
  `reachesEveryBundle` on the access bundle permission service, which keeps its own copy of the list in step. A personal value save locks those role rows, the cleanup after a revoke keeps the values
  of anyone holding one, and a delegation reads a group's reach from them, all filtering by that list, so a role added
  to it is added everywhere at once. Granting a role that reach is a decision about bundles, never a side effect of a
  permission.
- The creator grant exists only for a creator with a direct project membership. A group-inherited admin gets
  none, so no individual grant row ever outlives its owner's membership.
- A cross-org or ungranted id is 404, never 403, and mint uses one message for an unknown and an ungranted
  name, so the error never confirms a bundle exists.
- Mint is the only endpoint addressed by bundle name; every resource path stays on ids. It is the only one a
  human or the CLI hand-writes, and names are slugs unique per project, so the CLI posts the name straight
  through instead of resolving it first. PAM does the same with `path: "folderName/accountName"`.

## Sessions and resolve

- The token is the lookup key, so it is stored as sha256 (not bcrypt) and returned exactly once.
- A session carries at most one bundle, and none when it carries only services it lists by name or sends inline. The session API
  takes an optional `accessBundle` name and returns `accessBundle` as `{ id, name }` or null; the router still
  accepts the old `accessBundles` list (at most one name, mapped in a preprocess so the API reference does not
  show it) until 2027-01-04, the date in the router's comment. Storage was not narrowed: the junction
  table keeps `position`, resolve orders by position then name, and the Go matcher breaks ties by slice order,
  so allowing more than one bundle again would be an API change, not a migration. It would also need a
  decision `bestMatch` does not make: it picks by host specificity alone, so a restricted winner would 403
  a request the other bundle's unrestricted service would have served.
- The bundle on a session is a ceiling fixed at mint and intersected with live reachability on every resolve.
  It can shrink and grow back, never past what was minted.
- Grants are read fresh on every resolve. The actor's role comes through the platform's permission cache
  (10 second marker), so a promotion or demotion can lag by that much on top of the proxy's poll.
- Resolve requires a live session-read permission, not a membership row: a lapsed time-limited role leaves
  its row behind, and a role row alone would fall through as member. An actor removed from the project
  surfaces as `ProjectMembershipNotFound`, which resolve turns into a 401 so the proxy drops the session on
  the next poll instead of riding its grace window.
- Removing an actor from an Agent Vault project does not revoke their sessions. The sessions resolve to nothing while
  the actor is out and work again if the actor is added back.
- Disabling a machine identity (`identities.isDisabled`) does not revoke its sessions either. `$authorizeSessionOwner`
  reads the flag from the primary on every call and answers 401 while it is set, so resolve, the services list and the
  skills fetch stop at once and work again when the identity is enabled.
- Session actor columns are `SET NULL` so history survives the actor. Resolve refuses a session with neither
  id: a null actor id reaches the membership lookups as `IS NULL`, matches user rows, and resolved as admin.
  `actorType` is stored at mint because `SET NULL` erases which kind of owner it was. It stays nullable (a pod
  on the previous release writes none) and `toSessionActor` falls back to the backfill's guess.
- When `SET NULL` leaves a session with neither actor id, `updatedAt` is the only record of when the owner
  went, and the session log service retires the session from it. So nothing writes to such a row: label and
  metadata edits are refused and revoke is a no-op (the session already reads as revoked). The guard sits in each
  write's own SQL on the primary (`updateLabel`, `lockForEdit`, `revokeIfActive`), not in a check on the session
  read beforehand, which
  can come from a replica that hasn't seen the deletion yet. A new write to sessions needs the same guard, or it
  reopens the session's late-log window.
- Status is derived from `revokedAt`, `expiresAt` and the actor columns, never stored: a session with neither
  actor id reads as revoked in the list and the status filter, so they agree with resolve refusing it. Expiry
  is enforced against the clock on every resolve; there is no expiry audit event, matching every other product.
- **Sessions are never deleted while the project exists**, so the Sessions page is a full history and a session's
  row keeps the key its logs need. Deleting the project deletes its sessions (`ON DELETE CASCADE`).
  The list therefore puts active sessions first, then newest first (`orderForList`), or one still in use would sink
  under every session that ended since.
- Anyone with a session token can read its skills and its services list with only the token, from Infisical
  (`GET /session/skills`, `GET /session/services`), or through any proxy at the same paths on the proxy's Infisical
  (see [The CLI](#the-cli)).
- `POST /session/revoke` revokes the session its `Authorization: Bearer agv_...` token names, so an agent holding
  its token can end its own session. Like `/session/skills`, `inject-identity` skips it and it takes no other
  credential. An unknown token is a 401; an already revoked or expired session is a 200, so it is idempotent. It
  writes through `revokeIfActive`, skips the owner-reach check, and is audited with the session owner as actor.
- **The agent reads the services list word for word.** `GET /session/services`
  (`agent-vault-session-services-fns.ts`) builds it from the rows resolve reads, without decrypting anything: the
  session's expiry, and each service's name, description, hosts, rules and placeholders (quoted, like names), never a
  credential or a value. The session's label is left out: someone's short summary of the session could steer an agent
  away from the prompt it was given. Under service-hosts the notes name the proxy's exception hosts (`allowedHosts`, up
  to 25), so an agent knows it can still reach a package registry. A service's description is written for that, so it also refuses invisible characters
  (`AgentVaultServiceDescriptionSchema`). A service is `needs-personal-values` exactly when resolve flags it
  `personalValuesMissing`: `toSetPersonalFields` counts a member's OAuth sign-in only while resolve would send it
  (`isMemberOauthConnectionUsable`, which resolve calls too), so `run` never configures an MCP server whose member has
  to connect again. `credential.memberProvided` (resolve's `memberProvided`) says part of the credential is a personal
  value: the session owner's, or for a session on a user's behalf, that user's (`personalValuesOwner`). `howToUse`, the
  notes and the built-in skill send a rejected credential to that person, not to an admin, who can't change another
  member's values. A service whose members sign in with OAuth (`memberSignsIn`) says the person has to connect their
  account, which covers a sign-in that expired. Its wording (`howToUse`, the notes) was measured with agents together with the
  built-in skill, so change the two together and measure again. A forwarding proxy names itself
  (`X-Agent-Vault-Proxy-Id`, `X-Agent-Vault-Proxy-Version`); a proxy in the session's project adds its traffic policy,
  and anything else (no id, a malformed one, another project's) only leaves the policy out. Not audited, like resolve.
- **A session token the replica doesn't have yet is looked up again on the primary** (`$findSessionByToken`, used by
  resolve, skills and services), so a session minted a moment ago isn't refused while the replica catches up. A proxy
  remembers a refusal for 5 seconds, so a refused first request would also refuse the agent's first requests. The rows
  minted with the session are just as new, so a session found that way (`onPrimary`) also reads its bundle links and
  inline services on the primary; otherwise it would resolve with no services at all.

## Sessions on behalf of users

A machine identity with a **delegation** can mint a session on behalf of a user (`onBehalfOf` on mint). The session
belongs to the identity: `identityId` is the identity, so only it and Agent Vault admins can list, read, label or revoke
the session or read its session logs, and the user never sees it. The user is kept as
`onBehalfOfUserId`, with `onBehalfOfUserName` and `onBehalfOfUserEmail` snapshotted like `actorName` and `actorEmail`;
resolve uses the user's personal values, and the user's reach narrows the identity's. A delegation
is one `agent_vault_delegations` row per identity and project, with a scope of `all-members` or `selected`, plus
`agent_vault_delegation_subjects` rows naming users and groups. Both reference an Agent Vault membership (`membershipId`,
`ON DELETE CASCADE`): the delegation its identity's, and each subject the user's or group's.

- **Never put the user in `userId`.** Ownership is `userId` or `identityId` alone (`isSessionOwnedBy`, the list's actor
  filter), so a user in `userId` would see the session and its logs. The DB check
  `agent_vault_sessions_on_behalf_of_check` keeps an on-behalf-of session an identity's.
- **`onBehalfOfUserName` is what marks the session on-behalf-of** once deleting the user sets the id to NULL, the
  same lesson as `actorType`. A session with the name and no id is orphaned: it reads as revoked
  (`isOrphanedSession`) and resolve refuses it, rather than resolving as the identity's own session with the
  identity's personal values.
- **Resolve re-checks the user every time**: active in the org, a live Agent Vault role, and a delegation of the owning
  identity that still covers them (`$getOnBehalfOfUserReach`, from `$authorizeSessionOwner`, which the skills fetch
  shares, so neither can reach a bundle the other wouldn't). The identity gets the checks every owner gets. Any miss
  is a 401, like an actor removed from Agent Vault. Removing a delegation revokes nothing, so its sessions work again
  if it comes back; revoking is what ends one. Settled the same way as removal from Agent Vault.
- **Reach is the intersection of the identity's and the user's, kind by kind** (`intersectReach`): a bundle needs
  both, through the admin role or a grant, and a service or skill listed by name needs both to reach it the same way,
  through a bundle they share or a grant on it that each holds. One reaching it through a bundle and the other through
  its own grant is refused at mint, because resolve reads a single reach for the session. This holds at mint and on
  every resolve. The user losing a grant drops what it gave like an owner's lost grant, with no 401.
- **Listing access bundles with `onBehalfOfUserId` or `onBehalfOfUserEmail` runs mint's delegation and user checks**
  (`agent-vault-on-behalf-of-fns.ts`, shared by both), then returns the bundles the user and the identity both reach,
  with setup state from the user's personal values, so an orchestrator can choose a bundle before it mints. The
  services list does the same, and its `personalValues` say only which of the user's values are set: never the
  personal variables those values use or the user's OAuth connection, which only the user may read.
- **Mint checks the delegation, then the identity's own bundles, then the user**, so an identity learns nothing about
  who is in the org until an admin has delegated it and granted it the bundle, and an unknown user gets the same message
  as an uncovered one. A request that names nothing, only inline skills, is refused before the user lookup when the
  identity holds no grant at all (`reachesNothing`), as `findOnBehalfOfListScope` does for the lists; keep that guard
  for anything else a member can send without a grant. Only a machine identity may send `onBehalfOf`. The user must be an active, accepted
  org member, as resolve requires.
- **The delegation read and write return `missingAccessBundles`, `missingServices` and `missingSkills`**, per user and
  group and in total: the bundles they can use and the identity can't, and the services and skills granted to them on
  their own that a session on their behalf still couldn't use, leaving out any in a missing bundle so nothing is named
  twice. Users and the identity go through `accessBundlePermissionService.getAccessBundlePermission`, the call mint
  uses, so the view can't disagree with mint; a group's reach is its own live role and grants, read directly since a
  group never holds a session. The list leaves it out, because it reads every covered user's access. The write works
  it out after its transaction commits and after the router writes the audit event, so a failure there can't leave a
  committed save unaudited.
- **Mint checks the user's access, then the caller's once more.** The permission functions, through
  `recordProjectAccess` in `server/lib/project-audit-context.ts`, leave the last actor they ran for in the request context,
  where the audit log reads the caller's permission metadata. The
  second call is memoized, so it costs no query; dropping it attributes the user's metadata to the identity.
- **The user's Read on sessions is checked with `can()`, not thrown through CASL**, at mint as on every resolve: the
  identity starts the session, so the user only needs a live Agent Vault role. A CASL denial would be recorded against
  the identity making the request.
- **TTL defaults to 1h, with no maximum for now**: the user didn't start the session and may not know it exists, so a
  cap probably belongs here too, but any TTL is allowed for now, `never` included. The route's `ttl` is optional rather
  than defaulted because the default depends on `onBehalfOf`.
- **The user can't see a session started on their behalf**: their list leaves it out, and get, label, revoke and
  session log reads answer 404, as for any session someone else owns. An admin finds it by either name, since search
  matches the on-behalf-of user too.
- **Coverage reads group membership without `isPending`**, the way the permission engine grants access through a
  group. Filtering it would refuse accepted users, since the flag is no longer cleared.
- **A subject is named by its own Agent Vault membership**, the rule bundle grants use: a user who reaches Agent
  Vault only through a group is covered by naming the group. Coverage itself is read live, so leaving the group
  ends it.
- **Leaving an Agent Vault project by any path deletes its delegation rows**, through the membership FK cascade: Agent Vault's own
  removal, the generic project membership routes, leaving the org, SCIM delete, and deleting the actor. So adding the
  identity, user or group back restores nothing. Deactivating (SCIM or org) deletes nothing; mint and resolve refuse
  through the `isActive` check. Membership rows keep their id while the actor stays a member (role changes only touch
  `membership_roles`), so a one-off migration that rewrites membership rows has to repoint these keys.
- **The dashboard changes a delegation one user or group at a time** (`POST` and `DELETE .../subjects`, candidates from
  `.../subjects/available`), never through the whole-list `PUT`, so two admins editing at once, or a page holding an
  old list, can't undo each other's changes. `PUT` stays for API callers that set the whole list, and for scope.
- **A selected delegation whose subjects have all left reads as none** (404, left out of the list, refused at mint), and
  the next save replaces the row instead of reviving it.
- **A save locks parent rows, then memberships, then the delegation**, in the order deleting or removing them does:
  `FOR KEY SHARE` on the identity, users and groups, then the memberships `FOR SHARE` in id order. Changing the order
  brings back deadlocks with identity deletion and with removal from Agent Vault. A removal that deletes several
  memberships locks them in id order first (`lockMembershipsById`), since a multi-row delete takes its rows in plan
  order. A remove or delete, which names no
  new subjects, still takes the identity's membership before the delegation row for the same reason. Every write locks
  the delegation row before reading or replacing it, and `updatedAt` moves only on a save or a real add or remove.
- **Delegation routes take `projectId` in the query string on every method**, like the session log settings: they are
  addressed by machine identity, and an identity can be in several Agent Vault projects.
- **Delegation routes take no `AuthMode.OAUTH`.** A delegation lets an identity act as other users, so no delegated token
  reads or changes one.

## Services and bundles

A service belongs to the project (`agent_vault_services.projectId`) and a bundle holds it through a link
(`agent_vault_access_bundle_services`), the way skills work. `/services` creates, edits and deletes them, and
`POST`/`DELETE /access-bundles/:id/services` add and remove a link. `POST` takes `serviceIds` (as skills take
`skillIds`) and is all or nothing: one missing or conflicting service adds none, so the error can name it and the
dialog never leaves a half-added batch; ids already linked come back in `skipped`. Personal values, OAuth sign-ins and tool loading are
keyed by the service, so a member sets them once however many bundles give them the service.

- **Names are unique per project** among the project's services (`agent_vault_services_project_name_unique`, partial on
  `sessionId IS NULL`). A bundle read still puts `accessBundleId` (the bundle read) on each service, hidden from the
  API docs: Python SDK v1.4.0 and older require it, so keep it until 2027-01-04.
- **A bundle can't hold two services covering one host**, so a host change is checked against every bundle the service
  is in, and a create into bundles or a link against the bundle it joins (`checkHostPatternConflicts`). Under the
  bundle row locks, after the project's `AgentVaultServiceNames` advisory lock.
- **A session's inline service wins over a bundle service with the same name, except an override.** Resolve and
  `GET /session/services` both pick one service per name through `withoutShadowedServices`, so the agent, the proxy
  and the session logs see the same set. Use that helper in any new path that lists a session's services. An override
  (`isOverride`) wins over an inline service of its name instead, because it narrows the methods and paths a listed
  service allows on its hosts (its own masking and hook apply there instead, as for any more specific host) and the
  session's sender must not be able to switch it off; a mint refuses that name (`assertNoOverrideConflicts`). Admins can
  add or rename bundle services while sessions are live; a mint still refuses an inline service that clashes with its
  bundle, re-checked in its transaction under `AgentVaultServiceNames`, because the caller can rename it right there.
  Adding and removing a link take that lock too, so `updateService` can read a service's bundles and lock them.
  Deleting a bundle or a service drops its links by cascade without the lock, which only ever removes a link.
- **Removing a service from a bundle keeps it in the project**, and clears the personal values of everyone who no longer
  reaches it through any bundle or a grant of its own (`clearPersonalValuesAfterRevoke` with `everyActor`), admins
  excepted. Deleting a service cascades to its links and everyone's values, and deletes its grants.
- `agent_vault_services.accessBundleId` and the `agent_vault_session_inline_services` table are kept for one release, so
  pods on the previous release keep resolving while this one rolls out. Nothing in this release reads them. Two writes
  keep an old pod from brokering a service a bundle no longer holds: removing a link clears a matching
  `accessBundleId` (`clearLegacyAccessBundle`), and deleting a bundle sets it null through the foreign key. Keep both
  until the next release's migration drops the column and the table.

## Inline services

An Agent Vault admin can send services with a session itself, without an access bundle or alongside one, for a caller
that holds its own credentials and needs a host for one session only. The API sends them in the session's `services`,
beside the services it lists by name (`isInline` tells the two apart on reads and in the mint audit event's `services`); the code and the Sessions page say inline services, which is what tells them apart from a bundle's. They are rows of `agent_vault_services` with `sessionId` set, sharing every column and
child table with a project's services so the two can't drift, and only `agent-vault-session-inline-service-dal.ts`
reads or writes them. They belong to that session alone: nothing edits them, no bundle or other session reads them, and
only resolve opens their secrets. The `agent_vault_services_inline_only_check` keeps member fields off them in the
database too; the OAuth shapes below are checked in code.

- **They take `create-with-inline-services` on sessions, at mint and on every resolve, and only the admin role holds it.**
  Whoever starts the session decides which hosts it reaches and with which credentials, the same call as writing a
  bundle's services. It also keeps `service-hosts` meaningful: a proxy lets through any host a session's services
  cover, so an inline service from anyone else would open any host they chose. Resolve and the services list send
  inline services only while the session's owner (the identity, on an on-behalf-of session) holds it, so a demotion
  keeps the bundle and drops the inline services until the owner holds it again, the way a lost grant drops a bundle.
- **No value may wrap text in double braces, and resolve never expands one.** Whoever starts the session names its
  hosts, so a variable reference would let them send any variable's value to a host of their choosing, and the stored
  `{{<uuid>}}` form is refused by the same rule (`acceptsNoVariableReferences` on every value field). Resolve adds
  inline services after `$expandVariableReferences` and `$applyPersonalValues`, so the rule doesn't rest on the refusal
  alone. The one exception is an OAuth credential naming an OAuth variable (④ below): only admins mint inline services,
  and admins are trusted to decide where tokens go, as they are when a bundle service names one. It still takes
  `read-value` on variables, as a bundle service's does.
- **No member-provided fields.** Every value arrives with the mint. The schema accepts them, hidden, so
  `prepareInlineServices` refuses them by name, as a bundle service's create refuses fields its type doesn't take.
- **OAuth comes in two shapes, and neither has a sign-in** (no `authorizationId`, no sign-in link on sessions).
  ④ `{ type: "oauth", variable: "KEY" }` names a global OAuth variable. Mint checks `read-value` before the key lookup,
  so a missing key can't be told from an unreadable one, and `bindInlineOauthVariables` stores
  `{ source: "variable", variableId }` with no reference row, so the variable can be deleted while the session is live.
  Resolve then sends the service with `credentialRemoved` and `personalValuesMissing`, so a current proxy refuses it by
  name and an older one fails closed with a 403. ⑤ sends `accessToken` (and optionally `refreshToken`, `expiresAt`,
  `clientSecret`) with the provider's `authorizationEndpoint`, `tokenEndpoint`, `clientId` and `scopes`. They are
  checked like an OAuth variable's import and stored as sent, sealed in `encryptedCredential`, deleted with the
  session's other secrets, and refreshed in place by `inlineTokenHolder`. Its reads and writes
  (`findOauthTokensByIdPrimary`, `compareAndSwapOauthTokens`, `addOauthRequiredScopes`) live in
  `agent-vault-session-inline-service-dal.ts`, the only code that touches inline rows; `serviceTokenHolder` skips them.
- **The name is optional.** An unnamed service goes by its first host (`inlineServiceDisplayName`), worked out on the
  server only: resolve (so the proxy's messages and session logs), the audit log and the session responses all send
  that name, so `name` is never null on the wire and the frontend shows it as is. Mint refuses a name, given or
  fallen back to, that another inline service or a service in the session's bundle already goes by, so a name in a
  session log always points at one service. Resolve sends `accessBundleName: null` for an inline service.
- **The host rule of one bundle's services applies across the session**: two inline services covering the same pattern
  are refused, and so is one covering a pattern the session's bundle covers. Mint checks it without the bundle lock, so
  a later bundle edit can still create the overlap; resolve puts the bundle's services first, and the Go matcher breaks
  a tie by slice order, so the bundle's service gets the host.
- **Secrets go when the session ends; the rest stays.** The credential (`encryptedCredential`), the custom header and
  substitution values (`encryptedValue` on the child rows) and, on rows minted before hooks became their own resource,
  `encryptedHookSecret` are set to NULL together with `secretsDeletedAt`, in one transaction. The row keeps the name, type, hosts, rules, credential type, header names
  and placeholders, since sessions stay until their project is deleted and the Sessions page shows what an ended session
  could reach. Revoke deletes the secrets in its transaction, and the hourly `FrequentResourceCleanup`
  (`deleteSecretsOfEndedSessions`) catches sessions that expired or lost their owner, matching `deriveSessionStatus`.
  Neither writes the session row, so an ownerless session's `updatedAt` never moves. `ttl: never` is allowed, so such a
  session keeps its secrets until it is revoked or its owner is deleted.
- **Resolve opens an inline service's values with `openInlineServiceSecrets`**, which returns none once
  `secretsDeletedAt` is set or any value it needs is missing, so resolve leaves the service out rather than send a
  half-built one. Only a pass-through service, or one using an OAuth variable, with no custom headers or substitutions
  goes out with nothing sealed.

## Services a session lists by name

Mint's `services` also takes a project service's name as a plain string, beside or instead of an access bundle and
inline objects. `agent_vault_session_services` links the session to each one with the `position` it was sent at, which
inline services share, so reads (`withSessionServices`) return both kinds in the order sent.

- **A listed service has to be one the owner reaches.** An admin (a role in
  `AGENT_VAULT_ROLES_REACHING_EVERY_BUNDLE`) can list any project service, even one in no bundle; anyone else only a
  service granted to them on its own or in a bundle granted to them, directly or through a group; an on-behalf-of
  session only one both the identity and the user reach the same way. An unknown name and an unreachable one get the
  same 400, so mint never confirms a service exists. Keep this on `serviceIdsReachedThrough`, or listing becomes a way
  round a grant.
- **Resolve re-checks it on every poll.** `findResolvableServices` returns a listed service only while the owner's live
  reach holds it, through a link to a bundle in that reach or a grant on the service (no check when the reach is
  everything), so losing either drops the service and deleting the service drops it by cascade. A listed service resolves with `accessBundleId` and `accessBundleName`
  null, like an inline one, so a null bundle never means a service was sent with the session; catalog names are unique
  per project, so the proxy's inline-first rule never has two candidates.
- **A listed service brings its bundles' overrides.** An exact host beats a wildcard, so a bundle restricts or
  re-credentials one host of a wildcard service with a second service for that host. Listing the wildcard service alone
  would drop that, so `findOverridesOfServices` adds every service that a bundle in the owner's reach holding the
  listed service uses for one of its hosts, and their own overrides in turn, read live on each resolve. A service
  reached only through its own grant brings none. They resolve with
  `isOverride`, credited to that bundle, and go out after inline services, so they only take a host no other service in
  the session names exactly. Not when the reach is every bundle: that owner could list the wildcard service alone
  anyway. Keep any new path that resolves a session's services on `findResolvableServices`, or listing becomes a way
  round a bundle's override. A mint checks inline names against them through `findServiceOverrides`.
- **Names are unique across the whole `services` array**, listed and inline together, refused in the schema (422) like a
  duplicate inline name. Host patterns are checked like a bundle's services: listed ones against the bundle's and each other at
  mint, and inline ones against both (`assertNoServiceConflicts`). The check of listed ones runs off the replica to fail fast,
  then again in the mint's transaction under `AgentVaultServiceNames` on the primary, because an admin can add a
  service to the bundle or change a host right then.
- **Reads return only what identifies a listed service** (`id`, `name`, `type`, `description`, `hostPattern`, `isInline: false`); the
  service's settings belong to the services API, which a member reaches through their bundles.

## Skills a session lists or sends

Mint's `skills` takes a project skill's name as a string or an inline skill as `{ files }`, the upload body of a project
skill, with name and description read from its `SKILL.md`. `agent_vault_session_skills` links listed skills with the
`position` they were sent at; inline skills are rows of `agent_vault_skills` with `sessionId` and the same positions,
each with one `agent_vault_skill_versions` row holding its files, so reads return both in the order sent, told apart by
`isInline`. Only `agent-vault-session-inline-skill-dal.ts` reads or writes inline skills, and nothing edits them.

- **Every project skill query leaves inline rows out** (`whereNull("sessionId")`, as `agent-vault-skill-dal.ts` does
  through `projectSkills`, and the project resolver for `/skills/:skillId`), so no list, read, count, bundle link or
  picker sees them. Project names are unique only among project skills (`agent_vault_skills_project_name_unique`,
  partial on `sessionId IS NULL`), so a project skill may share a name with a live inline skill, and inline skills
  don't count toward `AGENT_VAULT_MAX_SKILLS`.
- **A listed skill follows the listed-service rule exactly** (`skillIdsReachedThrough`, shared with the skills list's
  scope): admin any skill, member only skills granted to them on their own or in a bundle they reach, on-behalf-of only
  skills both reach the same way, and an unknown name gets the same 400 as an unreachable one. `findSessionSkills`
  re-checks it on every fetch, so a lost bundle or grant, or a deleted skill, drops it from the next agent start.
- **Inline skills are validated like an upload** (`prepareInlineSkills` runs `validateSkillFiles` and
  `assertSkillNameNotReserved`, prefixing each error with the skill) and sealed whole with the project's SecretManager
  key. At most 5 per session, and their files share the session create body limit (`AGENT_VAULT_SKILL_UPLOAD_BODY_LIMIT`,
  2 MB). Names are unique across the whole `skills` array, refused in the schema (422) by reading each inline
  `SKILL.md` (`skillNameOf`).
- **A session lists at most 20 skills by name** (`AGENT_VAULT_MAX_SESSION_SKILLS`): with the bundle's 25 and the 2 MB of
  inline files, every skill at 1 MB still fits the 64 MB that released CLIs and proxies read from `GET /session/skills`.
  Raise it only with those read limits; `agent-vault-session-skills-response.test.ts` works the worst case out from the
  limits and fails if a change passes them.
- **Delivery:** `getSessionSkills` returns bundle and listed skills (a skill in both once, as the bundle's), plus inline
  skills while the owner holds `create-with-inline-skills`, each as version 1 with its own row id. Each skill installs as a
  folder of its name, so mint refuses an inline skill named like one in the session's bundle (`SkillConflict`, as inline
  services refuse a bundle's), and at fetch a project skill wins over an inline one of its name: one that joined the
  bundle, or took the name, after the session was made.
- **Files go when the session ends; the row stays.** The version's `encryptedFiles` is set to NULL and the skill's
  `filesDeletedAt` set at revoke (both revoke routes) and by the hourly `deleteFilesOfEndedSessions`, the same predicate
  and cron as inline service secrets. Only an inline skill's version may have no files, so a project read that opens
  files goes through `findByVersion`, which never returns one.

## Database and SSH services

`postgres`, `mysql`, `cockroachdb`, `clickhouse`, `redis` and `ssh` are service types like `http` and `mcp`, in the
same registry (`AGENT_VAULT_SERVICE_TYPES`), tables and grants. The agent reaches one with `infisical agent-vault connect <name>`,
which opens a local port and tunnels each connection to the proxy as `CONNECT <name>.svc.agent-vault:1` over TLS.
The proxy then runs PAM's protocol handler, which logs in as the service's account.

- **Three config shapes.** `postgres`, `mysql`, `cockroachdb` and `clickhouse` take `database` and `tls`; `redis`
  takes `tls` but no `database`; `ssh` takes neither. The router schemas (`nativeHasDatabase`, `nativeHasTls`),
  `toServiceTypeFields` and `serviceTypeReportFieldsOf` each branch on this, and `toServiceTypeFields`'s default arm
  is the SSH shape, so a new type needs its own arm there.
- **`hostPattern` is NULL for these types, and the DB enforces it both ways** (`("type" IN ('http','mcp')) =
  ("hostPattern" IS NOT NULL)`). The server lives in `config` (`host`, `port`, `database`, `tls`, and ClickHouse's
  `nativePort`). A copy of the host
  in `hostPattern` would let HTTP matching, which has no type filter, attach the database or SSH password as a Basic
  header to any web request to that host, on new and old proxies alike. With no pattern an old proxy, which reads an
  unknown type as `http`, matches nothing. Host-overlap checks skip NULL patterns (`findHostPatternConflicts`), so a
  database never conflicts with an HTTP service on the same host. Every reader of `hostPattern` handles NULL.
- **The name is how the agent connects**, so it is at most 63 characters (one DNS label) and an inline one must be
  given (the router requires it). `host` takes a host name (letters, digits, `-` and `_`, which Docker Compose names
  use) or an IP. `host` and `database` refuse `{{`: variables aren't expanded there yet. Postgres pins `database` (PAM's handler overwrites the
  client's); MySQL, CockroachDB and ClickHouse only start in it, and the account's grants decide which other databases
  the agent can use.
- **ClickHouse has two ports.** `port` is the HTTP interface (required, with no default, since TLS and plain HTTP use
  different ports, so it is left out of `AGENT_VAULT_NATIVE_DEFAULT_PORTS`) and `nativePort` the optional native TCP
  one clickhouse-client needs; the proxy serves both on one local port. They must differ (`checkConfig` on the
  registry entry, since a refined schema loses the `shape` the field checks read). An update sends `nativePort: null`
  to remove it, which `buildServiceConfig` drops before parsing; any other null still fails the schema.
- **Resolve sends `native: { host, port, nativePort, database, tls }`**, built by `toResolvedNativeTarget`, with
  `nativePort` null for every type but ClickHouse, never the raw config, so fields of other types stay off the wire. HTTP and MCP services send `native: null`. The proxy prefers an inline
  service over a bundle one with the same name (`accessBundleName === null`), so a bundle edit made after a session
  started can't redirect `connect db` to another database.
- **Credentials.** `basic` for every type, and it must have a username (set, or left to members). A Redis username
  other than `default` (a `{{variable}}` one, or one left to members, counts as named) needs a password unless the password is left to members
  (`assertRedisUserHasPassword` on create and on the merged update, and the same check on an inline mint): PAM's Redis
  handler sends AUTH only with a password, so the user would connect as `default`, which on a stock Redis has no
  password and every permission. `ssh-key` (username,
  private key, optional certificate) for `ssh` only, enforced by a CHECK too. Its parts span lines, so it takes no
  member-provided field and no `{{variable}}` yet: personal values and variables refuse line breaks. A partial update
  keeps the parts it leaves out, and `certificate: null` removes the certificate; when none is stored it changes nothing,
  so it neither rewrites the secret nor audits a replaced credential. Keys are not checked on save, as in PAM; the proxy
  refuses an unusable one when a connection is requested.
- **TLS to the database** is `{ enabled, verify, ca }`, defaulting to enabled and verified, merged one level deep on
  update. A `ca` is parsed on save. It applies only to the proxy's leg to the database. An update can't send
  `database: null` or `tls: null` to a type that has the field (null is only the read-back of a type without it). The create event
  records `hasTlsCa`, and an update records `tlsCaChanged` (`set`, `removed` or `replaced`) only when the stored CA
  changed, compared ignoring whitespace.
- **`GET /api/v1/agent-vault/session/proxy-ca-fingerprints`** (session-token auth, like `/session/skills`) returns
  the `rootCaFingerprint` of every proxy in the session's project, so `connect` can pin the proxy's CA without
  trusting the proxy for it. It never returns the fingerprint of a stored certificate that differs from it: that is a
  CA no proxy serves. It skips proxies whose `heartbeat` is NULL: revoke and rotate clear it and there is no revoked
  flag, so a revoked proxy's CA stops being trusted (a rotated one returns at its first heartbeat).

## Proxies

- There is no enrollment. Create and rotate return a proxy token (the non-expiring access JWT) and every proxy
  process starts from it, loading its settings and CA from `POST /proxy/bootstrap`. Create and rotate each write
  `tokenVersion` and the new CA in one statement, so no response ever pairs a token with the wrong CA. Proxies
  enrolled before enrollment was removed keep running from their saved state on disk; the CLI's read-only
  support for that is due to be removed after 2026-12-21.
- Infisical generates and keeps each proxy's CA (cert in plain text, key sealed with the project data key) at
  create and on every rotation, and fills one in at bootstrap for a proxy enrolled before that, with
  `storeRootCaIfMissing` deciding races. A proxy serving its own CA (`--ca-cert`) reports it at bootstrap and is
  sent none; the stored CA is kept for processes that don't bring one, and the row shows whichever CA the latest
  start reported. Create and rotate record the new CA's fingerprint so it can be pinned before
  anything starts, except that rotate keeps the fingerprint of a proxy serving its own CA (it is the only record
  of that, and the next start reports the same CA); a row with no certificate predates stored CAs and gets the
  new fingerprint. Bootstrap's fingerprint write is tied to the token version
  it checked, so a start on a rotated token can't overwrite it.
- Agents still fetch the CA from the proxy's own unauthenticated `/_agent-vault/ca`, so the agent's trust path
  has no dependency on Infisical. `GET /proxies/:proxyId/ca` (proxy Read) also returns it, for code that
  can't reach the proxy's HTTP port, such as an E2B orchestrator. It returns only the CA Infisical holds: a
  proxy serving its own CA reports just the fingerprint, so a fingerprint that doesn't match the stored
  certificate is a 409. A row with no certificate predates stored CAs and is a 409 that says to rotate the
  token. The fingerprint is only written at create, rotate and bootstrap, so a proxy that changed its own CA
  while Infisical was unreachable is recorded only at its next successful start; until then the download can
  return Infisical's CA.
- Health is judged against `heartbeatTTL`, the interval the proxy was running when it last checked in, not
  the row's current `pollInterval`. A proxy learns a new interval on its next poll, so comparing against the
  saved one would report a live proxy as unreachable until then. Gateway v2 does the same.
- The proxy token is non-expiring and revoked by bumping `tokenVersion`, which the auth plugin checks on every
  proxy request. Revoke Access goes through the shared resource-auth revoke; rotating brings a revoked proxy back.
- The traffic policy that only lets through hosts a session's services cover is `service-hosts` in the admin API
  and the UI, and its old name `bundle-hosts` is still accepted as input. The row still stores `bundle-hosts`, and
  bootstrap and heartbeat still send it: a released CLI blocks only under that exact value and lets every host
  through under one it doesn't know, and an older pod reading a stored `service-hosts` would pass it straight on.
  `toStoredTrafficPolicy` and `toTrafficPolicyView` do the mapping. Retiring the old name takes a CLI release that
  accepts both, time for older CLIs to age out, then a migration of the rows and a switch of what proxies are sent.
- Resolve is not audited: once per poll per session would swamp the audit table. Bootstrap is not audited
  either, since a proxy run as a sidecar starts once per agent run.

## MCP gateways

An MCP gateway is a row in `agent_vault_proxies` with `type = 'mcp-gateway'`: it serves MCP to apps we don't run
(Claude, ChatGPT, VS Code, Codex), which sign in through Infisical's OAuth server. Always say "MCP gateway", never
"gateway" alone: Infisical Gateway is another product. `hosting` says who runs it: `self-hosted` is the CLI's
`agent-vault mcp-gateway` at the customer's `publicUrl`; `managed` is served by the API, one per project (see Managed MCP
gateway). Read any gateway's URL through `getMcpGatewayResource`, never `publicUrl`, which a managed row doesn't have.

- **One table, a fixed `type`** (`proxy` or `mcp-gateway`, set at create and never changed), so token auth, heartbeat,
  polling, resolve, credential refresh, usage, session logs and audit stay one implementation. DB checks keep the types
  apart: a self-hosted gateway has a `publicUrl` and no CA, a managed one has neither, `tokenVersion` 0 and no heartbeat,
  a proxy has a CA and no `publicUrl` and is always self-hosted, and only a managed row can be off; traffic policy only
  applies to proxies. `/proxies` and `/mcp-gateways` each read and write only their own type, and the per-project cap
  counts per type (self-hosted gateways only). Both share the `AgentVaultProxies` permission.
- **The server enforces the type, not the CLI**: bootstrap returns `type` (and no CA for a gateway) so the CLI can stop
  early. Before any CA work it refuses, with the 403 `AgentVaultProxyTypeMismatch`, a body `type` (the command the CLI
  was run as) that differs from the row's, and a `servedCaCertificate` sent with a gateway's token, which a released CLI
  sending no `type` does from `proxy --ca-cert`, so a token run with the wrong command writes nothing. Resolve, credential-refresh and
  missing-scopes refuse a session token from a gateway and an app access token from a proxy with the same 403. Anything
  that serves agents only (the CA download, CA fingerprints for sessions, DB/SSH) skips gateways. A new runtime route needs the same check.

- **One sign-in is one MCP session**: an `agent_vault_sessions` row with `source = 'app'`, no `tokenHash`, the user as
  owner (never an identity or on-behalf-of; DB checks enforce it), `oauthClientId` and `oauthClientName` snapshotted, and
  `oauthTokenSessionId` pointing at core's `auth_token_sessions` row (`ON DELETE SET NULL`) and `mcpGatewayId` at the
  gateway it signed in through (`ON DELETE SET NULL`). `recordSignIn`
  (`agent-vault-mcp-endpoint-service.ts`) inserts it in Agent Vault's own transaction after re-reading the gateway
  `FOR SHARE`, and refuses if the gateway is gone, its URL changed, or it is a managed one turned off. The OAuth Server calls it after committing the
  sign-in's session and before issuing a code, and revokes that session if it throws, so the two never commit together:
  the OAuth Server is a domain and does not share its transaction. Do the KMS work and every read before calling
  `authorizeResourceConsent`, except the re-reads `recordSignIn` makes under its locks (the MCP gateway row and the
  project's allowed apps), which have to happen in its transaction to mean anything.
- **Status rule**: an MCP session has ended when `revokedAt` is set or `oauthTokenSessionId IS NULL`
  (`isEndedOauthSession`, inside `isOrphanedSession`). Every write guard, status filter and the late-chunk window use
  it; a new write to sessions needs the same guard. Core deleting the sign-in (password change, sign out everywhere, a
  refused refresh) ends the session with no Agent Vault audit event.
- **Reach is `serviceScope`, never the absence of rows**: `all` is every service the owner reaches that an MCP gateway
  serves (MCP services, and PostgreSQL and CockroachDB services with `availableThroughMcpGateways` on), read live by
  `findOwnerServices` (one row per service; empty reach is `[]`), pass-through services included. `selected` is
  reserved for a service picker; until resolve reads its list, `$findSessionServices` gives any reach but `all` no
  services, so it never fails open.
- **Resolve, credential-refresh and missing-scopes** take exactly one selector: `x-infisical-agent-session` or
  `x-infisical-agent-vault-access-token`. For the access token: the OAuth Server's `oauthResourceService.verifyResourceAccessToken` with the
  calling gateway's org and `getMcpGatewayResource(gateway)`; then the session found by `oauthTokenSessionId` must be `app`, signed in
  through the calling gateway (`mcpGatewayId`, so a session with none is refused), in its project and owned by the
  token's user. The gateway's own request is what passes the auth plugin, so `verifyResourceAccessToken` applies the org's sign-in
  policy to the token's user itself. Every refusal of the token is a plain 401 (`AuthenticationRefusedError`), never a 404, which the CLI reads as "service gone" on a
  refresh. A proxy-type caller gets the 403 `AgentVaultProxyTypeMismatch` instead. The other exception is Infisical Cloud's blocklist, which `$authorizeMcpSession` applies to the token's user right
  after that check (the blocklist is EE, so it can't live in the OAuth Server): a blocked user or org gets the 403 `AccountBlocked` or
  `OrganizationBlocked`, which the CLI treats like the free plan limit (credentials dropped at once, the server's
  message shown, service back within seconds once the block is lifted), so a block is never mistaken for an outage. Never decode an OAuth JWT in Agent Vault.
- **A self-hosted gateway's public URL is unique per org** with no DB constraint (the table has no org column; one named `orgId` would
  shadow `projects.orgId` in `findByIdWithOrg`). Every write of it goes through the MCP gateway service's create and update, under
  `PgSqlLock.AgentVaultProxyPublicUrl(orgId)` with the check inside. Every lookup by URL (`findMcpGatewaysByPublicUrlInOrgs`)
  names its orgs: the approval page only the user's root orgs (a registered app only its own), refresh only the token's
  org. Never search URLs across orgs, and never name another org's gateway or project.
- **Sign-ins are bound to the gateway they were made through**: deleting a self-hosted gateway or changing its URL revokes its app
  sessions (`revokeActiveByMcpGatewayId`) in the same transaction as the write, with the gateway's row locked first so
  no sign-in through it lands in between, and records the count (`disconnectedAppSessionCount`) in the audit event. Only the rows
  are revoked, never core's sign-ins one by one: resolve refuses them, and `checkRefresh` refuses the next refresh (no
  live gateway by `mcpGatewayId`, or its org, project or URL differ), which deletes the sign-in. A URL reused for
  another gateway picks nothing back up. Removing the owner from the project or deleting the project reaps nothing
  either: resolve and `checkRefresh` refuse them. Rotating the gateway's token or revoking its access keeps sessions,
  which work again after a rotation. Delete, URL change, rotate and revoke are self-hosted only (`$assertSelfHosted`);
  the managed gateway is turned off instead, which keeps its sessions. URL lookups skip deleted projects, which Agent Vault can't restore, so a deleted
  project's URL is free at once.
- **Revoke** commits `revokeIfActive` first, so the revoke is always audited, then deletes core's sign-in
  (User Accounts' `sessionService.revokeSession`, outside the transaction, since its `SET NULL` would wait on the row lock). A failed delete is
  only logged: resolve refuses the revoked session and its next refresh is refused. A sign-in that had already ended is
  not written over.
- **The MCP gateway has its own authorization server entry**, so core's `/authorize` is untouched and still refuses a
  gateway's URL. The gateway names `${SITE_URL}/api/v1/agent-vault/mcp/oauth` (`getAgentVaultMcpIssuer`) as its
  authorization server; its RFC 8414 metadata (`/.well-known/oauth-authorization-server/api/v1/agent-vault/mcp/oauth`)
  points apps at Agent Vault's `/authorize` and at core's token endpoint, which issues and refreshes the tokens
  (`agent-vault-mcp-oauth-router.ts`). That `/authorize` looks nothing up, so it never says which URLs belong to a
  customer: it sends the query on to the approval page (same-origin), which reports a bad client, redirect URI or
  missing PKCE itself. A `response_type` other than `code`, a `redirect_uri` that isn't a URL, or a
  `code_challenge_method` other than S256 is refused by the route schema with a JSON error before that, as core's
  `/api/v1/oauth/authorize` does; only a broken app sends one.
- Root orgs only, and a gateway needs `SITE_URL` on https: creating a self-hosted one is refused without it, and the
  managed one lists as unavailable with the same message (`$cantServeReason`). The approval routes (`/mcp/authorization-requests`,
  `/mcp/authorizations`, `/mcp/authorizations/deny`) are JWT only and hidden from the API reference; the GET answers 200
  with a `refusal` once the client and redirect URI check out, so the page can always send the user back.
- Apps are always shown as their self-reported name plus the client ID's host; `agent-vault-known-mcp-apps.ts` adds
  `key` (null when not recognized), which also picks the allowed-apps switch (below). The client block is
  `{ id, name, host, key }` everywhere: the sessions API, resolve, audit events and the CLI's hook payload and session
  log.
- **Allowed apps** (`agent-vault-allowed-apps/`, `agent_vault_allowed_app_configs`, one row per project) decide which
  apps members may connect. `isAppAllowed` is the one rule: no row allows everything; a recognized key present in the
  row uses its switch; anything else (an unrecognized client ID, an OAuth application registered in the org, a key
  recognized in a later release) follows `allowOtherApps`. The first save stores every key known then (all on unless
  the request says otherwise) and later saves write only the keys they send, so turning off Other apps never turns off
  an app that was listed when the project saved. Reading the row drops anything that isn't a boolean and never throws,
  since sign-in and refresh read it.
- A save revokes, in its own transaction, the live app sessions in the project of every client blocked under the new
  config (not only the switches it changed, which also catches a sign-in an older pod let through), with the guards of
  `revokeActiveByMcpGatewayId` and only the rows, like an MCP gateway delete. Locks go allowed-apps advisory lock
  (`PgSqlLock.AgentVaultAllowedApps`, exclusive for a save, shared in `recordSignIn`), then the project's MCP gateway
  rows (`FOR SHARE` in id order for a save, the one MCP gateway in `recordSignIn`), then session rows. Keep that order:
  a save and an MCP gateway delete or URL change both write many session rows, and the MCP gateway lock keeps them from
  deadlocking. The approval page refuses a blocked app after the membership check (`app-not-allowed`, naming the
  project and app), `submitAuthorization` refuses it before the KMS work, `recordSignIn` refuses it under the lock,
  and `checkRefresh` refuses it as a backstop. A save is project `Settings` edit plus sessions `revoke-any`, and is
  refused in a sub-org, where apps never sign in.
- A recognized key proves the app only when its redirect is https on the vendor's own domain (Claude, ChatGPT).
  Claude Code, Codex and VS Code redirect to loopback on any port (RFC 8252 section 7.3, `RedirectUri.isRegisteredIn`),
  so any local program can present their client ID. Treat those keys as the app's claim, not proof.

## Managed MCP gateway

The CLI's MCP gateway, served by the API process (`agent-vault-managed-mcp-gateway/`), one per Agent Vault project, at
`POST /api/agent-vault/projects/:projectId/mcp` (`agent-vault-managed-mcp-router.ts`, its own Fastify plugin, on the
`inject-identity.ts` skip list, `rateLimit: false`). Members must get what the CLI gives them: `texts.ts` is copied
word for word from `packages/agentvault/` on the CLI's origin/main, so change both together. It lives in `ee/services/`
rather than `src/domains/` because it calls the legacy `agent-vault-*` services directly; it moves with them. Protocol is
stateless only (POST, no session id issued, SSE only as a `tools/call` reply), and upstreams get no protocol sessions:
2026 first, then 2025 without `initialize` and without an `MCP-Protocol-Version` header (a server then assumes
`2025-03-26`, which every SDK release accepts), remembered per service in `version-memo.ts`, keyed by service id and
never by URL alone, so one tenant's failures can't change another's calls. The memo stores the exact version that
worked (`{version, url}`; the fallback stores `2025-03-26`) and the era is derived from it, so a later protocol version
changes no stored value; a value in any other shape is ignored, never guessed at.

- **I1 A resource maps to exactly one gateway.** Managed URLs carry their project's id (a project has one managed
  gateway, I3), self-hosted ones are bare origins (`parseMcpResource`), so a token minted for one can never be accepted
  at another. The project id, not the row id, so the URL survives the row being recreated.
- **I2 The managed URL is a pure function of `SITE_URL` and the project id** (`toManagedMcpResource`). Never store it:
  it is the same shape on US, EU and self-hosted, and changing `SITE_URL` needs no migration.
- **I3 At most one managed row per project, and every project has one.** A partial unique index holds the first;
  `createProject` inserts the row through `createManagedMcpGateway` in its own transaction for the second, so every new
  way of creating a project goes through `createProject`. A project created, or a managed row deleted, by a pod of the
  previous version during a rolling deploy has none, and the migration's backfill never runs again, so listing the
  project's MCP gateways and an app's sign-in both create a missing row (`ensureManagedMcpGateway`).
- **I4 No proxy token authenticates as a managed row.** It has `tokenVersion` 0 and `getProxyForAuth` refuses it; never
  issue it a token.
- **I5 A session is used only through its gateway, project and owner** (`$authorizeMcpSession`, as for self-hosted).
- **I6 Off and the env switch pause; nothing in this feature deletes sessions except an explicit disconnect.** While
  `enabled` is false calls get a 403 with `MCP_TEXT.turnedOff` (MCP clients re-authenticate on a 401), sign-in is
  refused with `mcp-gateway-off`, and `checkRefresh` throws `OauthResourceUnavailableError` (a 503 `server_error`, so
  apps keep their tokens). `AGENT_VAULT_MANAGED_MCP_GATEWAY_ENABLED=false` (`isManagedMcpGatewayOnInstance`, read per
  request) does the same and also hides the row and 404s the route and its PRM.
- **I7 A session Agent Vault revokes stops on its next call.** Every Agent Vault path that revokes app sessions calls
  `markManagedMcpSessionsRevoked` after commit (a 5 minute key, longer than the auth cache and any replica lag), and
  every call reads it from the primary. A new revoke path does the same. Every other loss of access (member removed,
  role, grant or bundle change, core sign-in ended) is refused at resolve and takes effect within the auth cache's 60
  seconds, as the CLI's poll does; marking those would mean editing shared membership and session code.
- **I8 No session log row ships under two chunk ids, and a chunk counts once**: `claimBatch` marks the batch with its
  chunk id, `putCreateOnly` treats a 412 as stored, `commit` deletes only under a matching mark, and `claimChunk` counts.
- **I9 Nothing unmasked reaches the app, and managed never masks less nor allows more than the CLI.** It may refuse more.
- **I10 Nothing reaches Infisical's own infrastructure.** Every outbound call (MCP servers, hooks) goes through
  `openSafeHttpsStream` (pinned DNS, private-range check, https only, no redirects, no `HTTPS_PROXY`), OAuth refresh
  through `safeRequest`. A database connection checks its host once with `validateAndPinUrl` (the org's resolver,
  `reservedIpsMaxAgeMs`) and pg connects to the checked address, never the name (`checkPostgresHost`). Private
  addresses only under `ALLOW_INTERNAL_IP_CONNECTIONS`.
- **I11 No state a later request needs lives only in one pod's memory.** The load balancer sends each request to any of
  40 to 150 pods, so a per-pod cache rarely hits and per-pod state splits a session's view. The auth cache, revoked
  markers, call slots, rate windows, masking budget, version memo, usage counters and session log buffer are in Redis;
  only concurrency limiters, singleflight, the masking child and the 30 second reserved-IP list stay per pod.
- **Every Redis key the feature writes has a TTL or an atomic cap**, because Redis runs `noeviction` and a key without
  one fills it for good. When Redis refuses a write, skip the cache write, drop the log row, or answer busy; never fail
  open. Limits are code constants in `protection/limits.ts` (`MCP_LIMITS`), not env vars.
- **Keys that hold structured data carry a version**: `agent-vault-mcp-auth:v1:<sha256>` (the version is also in the
  HKDF info), `agent-vault-mcp-protocol:v1:<serviceId>` and `agent-vault-mcp-log:v1:{av-mcp-log}:…`. Bump the version,
  and the shape pin test in `auth-cache.test.ts`, whenever the cached sign-in shape (`TManagedMcpAuth`, the resolve
  output) changes: during a rolling deploy a new pod would otherwise read an old pod's entry without the new rule
  field for up to 60 seconds and enforce nothing for it. Counters, call slots, usage and the revoked marker stay
  unversioned, because they hold plain values and the marker must be seen by pods of both releases.
- **Tenant-fairness limits apply only on Infisical Cloud; safety limits apply everywhere.** Fairness is the five rate
  windows, the org's call slots across pods, the masking CPU budget per org and the session log's per-org cap; they are
  on only where the rate limiter is registered (`server.hasDecorator("createRateLimit")`, passed in as
  `enforceTenantLimits`, the rule in `server/plugins/AGENTS.md`), because a self-hosted instance is one tenant and
  would only throttle itself. `protection/` makes them no-ops when off, so callers never branch on the flag. Sizes,
  element and depth caps, timeouts, per-pod and per-sign-in call slots, the masking time limit and match cap, the
  session log's global and per-sign-in caps and the auth cache size limits protect the pod and stay on. Classify a new
  limit as one or the other before adding it. Per-pod call slots also give one org at most `orgPodCallSlots` of a pod
  where tenants share pods, and the same switch gives one org one of a pod's sign-in checks (`orgResolveConcurrency`)
  and its call share of DNS lookups. A tool call's or listing's slots are released when its reply has left for the app
  or the connection closed (`McpResponse.whenSent`), never when it was written: an app that stops reading would
  otherwise start call after call while its replies pile up on the pod. Keep that when adding a reply path, and check
  `hasRoomFor` before a tool call is sent, never after: a "busy" answer to a tool that already ran gets it run again. One sign-in's listings stop at `signInListingSlots` and share
  `signInListingUpstreamSlots` upstream requests on a pod, on every instance. The org window is charged only after the token is accepted, so junk tokens can't spend an
  org's requests. A token Infisical didn't sign for the URL's resource is refused in memory before the gateway row is
  read, because the URL is public and the route skips the global limiter. Only a token that then fails the database
  check counts against its IP (`unauthenticatedRequestsPerIpPerMinute`): apps sign in from addresses their vendor shares
  across every customer, so a missing, malformed, expired or forged token always gets the 401 challenge.
- **The managed gateway never names a service the member can't use to the app.** A service not yet connected (by the
  member or an admin) or that the gateway can't serve is left out of `tools/list`, never mentioned in the server
  instructions, and a call to it answers "Unknown tool" like a name that doesn't exist, so an app can't learn which
  services the org has. The member sees them on the approval page and the Services page instead. The CLI keeps its
  `<service>__connect` placeholder; don't port it.
- **The auth cache (`auth-cache.ts`) is encrypted per token**: key `sha256(token)`, value sealed with AES-256-GCM under
  an HKDF key derived from the token, so Redis alone reveals nothing. 60 seconds from when the rules were read
  (`validUntilMs`, which saving the entry again after a service token refresh never moves), capped by the token's
  expiry, nothing cached for a failed check, entries over 64 KiB skipped. The blocklist is matched again on every hit
  (root `AGENTS.md`, Cloud Blocklist), since the cache doesn't change when the list does.
- **Masking runs in a child process killed at a time limit** (`masking/mcp-mask-pool.ts`, `mcp-mask-child.ts`), never
  on the API pod's event loop: native RE2 can't be interrupted, and a pattern can pass the compile cap and still take
  seconds on one reply. One long-lived child per pod, forked lazily with an empty environment (it sees reply data and
  admin-written regexes, so it gets none of the pod's secrets) and its own `execArgv`. Never start a process per
  reply, because each spawn blocks the parent for about 7 ms per GB of RSS, and never run two children, because pods
  have 2 vCPU. The child's import graph is `re2` plus relative files (`isMaskingPatternTooComplex` lives in
  `agent-vault-masking-complexity.ts` for that reason); don't import the logger, config or anything under `@app/lib`
  into it. A reply that hits the time limit is withheld, the child is killed and respawned, and a crash or a pool that
  can't start withholds too: fail closed, never send the reply unmasked. A compiled rule set holds native RE2 memory
  that `--max-old-space-size` doesn't count and that eviction doesn't free until a collection (`re2` takes `maxMem`
  only on `RE2.Set`), so the child keeps few (`childMaxCachedMaskers`) and asks to be replaced once its RSS passes
  `childMaxRssMb`, between replies. Don't raise the cache without measuring the child's RSS on Linux; macOS hides it. `exchange.ts` only validates rules in
  process (`maskerFor`), and `scanJsonElements` runs before any job is sent. Four safeguards remain, because the kill
  bounds one reply, not an org's total:
  1. Every pattern compiles under a 512 KiB RE2 `maxMem` (`isMaskingPatternTooComplex`), checked at save and again in
     `compileRules` for patterns saved earlier; a service's combined `RE2.Set` gets 16 MiB, and any compile failure
     refuses the service.
  2. Each string is masked by itself behind an `RE2.Set` prefilter (`mcp-mask-run.ts`), so only the patterns that hit
     run. Never join strings into one text: `^`, `\A` and `\z` then mask less than the CLI, `\s` and negated classes
     match across the join, and values holding newlines can't be split back. Every string goes through
     `toWellFormed()` before any RE2 call, since RE2 throws on a lone surrogate.
  3. At most 100,000 matches per reply (`MCP_MASKING_MAX_MATCHES`); over it the reply is withheld.
  4. Masking time is charged to the root org per 60 second window (`protection/masking-budget.ts`, Cloud only), a
     killed job at 5 times its limit; over the budget, or with the org's pool queue full (`maskPool.hasRoom`), masked
     calls get the busy answer before the upstream call.
  JSON is always written back re-serialized after masking, even when nothing matched, so a duplicate key can't carry an
  unmasked value to a client that reads the other copy.
- **Session logs are best effort.** Rows wait in a shared Redis buffer (`session-logs/`, four Lua scripts) because one
  sign-in's calls land on every pod; a worker seals them with the session key, same format and AAD as the CLI, and
  uploads them. Rows over a cap (64 MiB global, 8 MiB per org on Cloud, 4 MiB per sign-in, 16 KiB per row) or still
  unshipped after an hour are dropped and counted, with no row saying so; the `admit` script trims a session's rows
  older than an hour at every write, so the buffer stays bounded while the sweep cron is down. An app still can't hide its own calls: a session flushes
  at once at 1,000 rows or 1 MiB, well under its 4 MiB cap, and the per-sign-in call slots and rate windows bound how
  fast it writes. The byte counters expire an hour after creation and clamp at 0, so a counter that drifted high can't
  stop logging for long. Never await a log write on the request path.
- **PostgreSQL and CockroachDB services are one generated `<service>__query` tool** (`executors/postgres/`), run by the
  gateway itself: `tools/list` builds it from the service with no connection, and `tools/call` routes it after the
  shared checks (`allowedTools` is MCP only). Any code that reads `svc.mcp` or `serverUrl` branches on the type first,
  and a refused database call is logged as a database row (`recordInbound`). The rules that keep one tenant's
  database from hurting a pod: every query has its own connection behind a `BudgetedSocket` (`dbSocketBudgetBytes`)
  and a `GuardedPostgresClient`, which closes the connection instead of throwing on a message pg can't place (an
  uncaught exception otherwise); COPY closes the connection; one `AbortSignal` deadline (`dbCallTimeoutMs`) covers
  host check, hook, connect, statement and close, sends Postgres a cancel request and settles the call whatever pg
  is still waiting on, since a pg-cursor promise can stay pending forever once its socket is gone. Report rows only
  after `closeConfirmed()` resolves with no error stored: pg-cursor drops an error that arrives after its Sync (a
  commit refused by a serialization failure or a deferred constraint), so `GuardedCursor.handleError` keeps it and
  the call reports it as the SQL error, never as rows. Any cut before ReadyForQuery says the outcome is unknown, and
  the row cap closes the portal, never cancels (a cancel rolls back an `UPDATE ... RETURNING`). `readCursorRows`
  sizes each batch from the socket budget left and the widest row so far, so wide rows end as truncated rather
  than cut; keep it off a fixed batch size. A resumed portal's tag counts only its last batch, so `rowCount` for a
  statement that returns rows is the rows it sent. Never send `statement_timeout`, `lock_timeout` or other timeout
  startup parameters (`getStartupConf` is fixed): PgBouncer refuses any it doesn't track. Pass pg every field and the
  password as a function, so it never reads the pod's `PG*` environment or `~/.pgpass`. The hook is asked once per
  query with the CLI's `connection` payload, before connecting, and fails closed. A query that logged in is billed
  once.
- **The CLI's cases are the tests.** `masking/mcp-masker.test.ts` ports `mask_test.go` and `hooks/mcp-hook.test.ts` the
  cases of `hook_test.go` (CLI repo, `packages/agentvault/` on origin/main). When the CLI changes either, port its new
  cases, keeping the bar at "never masks less, never allows more".

## Host and path grammar

`agent-vault-host-pattern-fns.ts` is the grammar of record. The CLI matcher (`packages/agentvault/match.go`) does
the matching at runtime and reimplements the same rules, so a change here needs the same change there.

- Paths are rejected _in a host pattern_; `allowedPathPrefixes` is a separate filter that never decodes.
  A filter is judged by what it _allows_, so the refusals are the load-bearing half. The grammar is an
  allowlist because a prefix is compared against the escaped path: one carrying anything Go's encoder
  rewrites could never match. `agent-vault-path-prefix-schemas.ts` is the grammar of record, `policy.go` the match.
- Methods and path prefixes are filters on a service that already matched, **not** part of the match key,
  so the same-bundle host conflict rule stays host-only. Two services on one host differing only by method
  is still a hard reject.
- A violation is a 403 from the proxy, not a withheld credential. `NULL` is the only "unrestricted"; an
  empty array is never stored.
- There is no version negotiation with the proxy. A binary predating this drops the new resolve fields and
  enforces nothing while the UI shows the rules. Settled: accepted while the product is in preview.
- A portless pattern means 443, and that is the whole of what keeps a credential off a plaintext wire:
  injection in the proxy is scheme-blind, so naming a port (`:80` included) is how an admin opts a service
  into brokering over http.
- A wildcard is the leftmost label only and matches exactly one label. This is what makes every pattern pair
  identical, contained or disjoint, which is what makes conflict detection exact. Do not loosen it.
- Conflict detection is an intersection over individual patterns, because `hostPattern` is a comma-separated
  set. Same bundle: hard reject. Across bundles: allowed, since a session carries one bundle they never meet.
- Patterns are stored as typed and normalised at match time. `*.com` is accepted; settled as not a bug.

## Tool allowlist

`allowedTools` on an MCP service names the tools agents may call. Like `allowedMethods`, NULL is every tool and an
empty array is never stored. Names are exact and case-sensitive, and the proxy compares them byte for byte.
`agent-vault-tool-name-schemas.ts` (mirrored in the frontend's `serviceSchema.ts`) holds the MCP spec's SHOULD as a
must: 1 to 128 of `A-Z a-z 0-9 _ - .`, which keeps out lone surrogates and U+FFFD (node-pg rewrites the first, Go
folds both). The Tools step drops server tools outside it, since they could never be allowed. The CLI's
`mcpNamePattern` is wider (it also takes `:` and `/`) and only decides whether the session log records a name; a call
outside it is logged unparsed and still checked against the list.

- **The proxy's `tools/call` check is the control.** While a list is set it reads every POST to the service, up to
  32 MiB, logs on or off, and refuses the whole request when any call names an unlisted tool, before the credential is
  attached. A larger body gets a 413. The check goes by the body, not the `Content-Type`: a body declared
  `application/json`, or one whose first byte after whitespace or a BOM is `{` or `[`, is parsed strictly, and any
  other body (a form-encoded OAuth token request) is forwarded. It fails closed: a compressed body, a charset other
  than UTF-8, `Mcp-Method`/`Mcp-Name` headers that differ from the body, JSON it can't parse strictly (duplicate or
  case-variant keys) and a `tools/call` with no tool name get a 400, and so does any other method that carries a body.
  In a refused batch only the entries that call an unlisted tool name it. A Streamable HTTP client (its `Accept` lists
  both `application/json` and `text/event-stream`) gets the refusal as a JSON-RPC error with status 200, since MCP
  clients read a 403 as an auth failure; a legacy SSE client gets 202 and the error on the event stream whose
  `endpoint` event named the POST's URL, as the server would answer, and the same body with a 403 only when the proxy
  hasn't seen that stream.
- **Hiding unlisted tools from `tools/list` is only a convenience.** The proxy filters any result shaped like a tool
  list, in JSON and SSE responses, by shape rather than by request id. It drops the agent's `Accept-Encoding` so the
  response arrives uncompressed. A response it can't rewrite (still compressed, over 1 MiB, unparseable) passes
  through, and a tool entry without a readable name is dropped.
- An older proxy enforces nothing, as with methods and paths.
- **Loading a server's tools for the service sheet** is `POST .../mcp-tools/list`, an action route on purpose: on
  create there is no service yet and the body carries a credential. It sends what a save of the same body would store
  (omitted values fall back to the saved service, variables expanded as resolve does), reads a pending OAuth
  authorization without claiming it, and refreshes a stored OAuth token through the usual refresh. The client is
  hand-rolled on `safeRequest`, not the MCP SDK, which would bypass the SSRF guard. It is not audited. A service
  whose members each provide the credential has none to load with, so the sheet sends the admin's own instead, as a
  credential the admin sets in full that only the list call sees: a typed token (`memberProvidedFields: []`), or a
  sign-in. A saved member-provided OAuth service signs the admin in as a member (`personal: true`, the stored client),
  so the read accepts an authorization of either intent; nothing claims it, and it expires unused.

## Hooks

A hook is a server of the customer's that the proxy asks before it applies substitutions and the credential, and that
allows or refuses the request. HTTP and MCP ask per request; Postgres, MySQL and SSH ask once per connection. The proxy
does the asking (`packages/agentvault/hook.go` in the CLI repo); Infisical stores hooks and sends each service's on
resolve.

- **A hook is a project resource with no rules of its own** (`agent_vault_hooks`: name, description, URL, sealed
  secret; `/hooks` routes are plain CRUD). Reads add `usedBy`, the project's services that use it. There are no
  session-level or inline hooks; if inline hooks come back, add them to saved and inline services together.
- **A service has at most one hook, stored on its row**: `hookId` (FK, `ON DELETE SET NULL`) plus the narrowing
  `hookMethods`/`hookPaths` (HTTP) or `hookTools` (MCP), null meaning every request or connection. No link table, so the
  hook saves in the same create or PATCH as the service. Every write sets all four columns (`toServiceHookColumns`,
  `NO_SERVICE_HOOK`), and readers ignore the narrowing whenever `hookId` is null: a hook deleted through the foreign key
  leaves an inline row's narrowing behind.
- **The API names the hook, never its ID**: `hook: { name, methods?, paths?, tools? }` on service create and update
  (`null` on update removes it, left out keeps it) and on an inline service at mint. An unknown name is a 404
  (`hookNotFoundByName`); a narrowing that doesn't fit the service's type is a 400 (`assertHookNarrowingFitsService`).
  The name is looked up again inside the write's transaction FOR KEY SHARE (`findByNameForService`,
  `findByNamesForService` at mint), so a hook deleted meanwhile is a 404 rather than a failed key.
- **Lock order is service rows, then the hook.** A service write locks its row and then the hook; `deleteHook` locks
  the project's services using the hook (FOR NO KEY UPDATE), then the hook, then reads them again under the hook's
  lock, clears their hook columns and deletes the hook. Keep that order in anything new that touches both.
- **Permissions**: flat CRUD on `agent-vault-hooks` (admin all, member `read`). Setting a hook on a service is like
  using a variable in it: Edit on services plus `read` on hooks, which naming a hook on an inline service also takes.
  Removing one takes only Edit on services. Service reads (list, single, bundle, create and update responses) and a
  session's inline services (mint, get and list) carry `hook: { id, name, methods?, paths?, tools? } | null` only for
  callers with `read` on hooks, and leave the field out otherwise, since null would claim there is none.
- **The secret is the admin's, write-only.** Sealed under the project data key as `{ value }` in `encryptedSecret`,
  never returned, audited only as `secretReplaced`. A PATCH without `secret` keeps it. The URL refuses a query string,
  userinfo and a fragment because it is shown in reads and audits. The secret is never variable expanded.
- **Edits reach live sessions on the proxy's next resolve**, since services reference the hook, not a copy. Sessions
  don't pick hooks: whoever mints a session gets each service's hook, so an admin's hook always applies.
- **Deleting a hook is never blocked**, and the response (`usedBy`) and the `agent-vault-hook-delete` audit event
  (`services`) list the services that lose it.
- **The plan flag gates writes that add or change a hook** (`agentVaultHooks`, `assertAgentVaultHooksOnPlan`): hook
  create, a hook edit of URL or secret, setting or changing a service's hook or narrowing (`isServiceHookChange`, which
  compares narrowing as sets, so re-sending the same hook in any order is free), and a mint whose inline service names
  a hook. Rename, description, removing a service's hook, deleting a hook, reads and resolve never check it, so a
  downgrade keeps existing hooks running.
- **Resolve sends `services[i].hook: { id, name, url, secret, methods?, paths?, tools? } | null`** (`findHooks`, kept to
  the session's project, retried on the primary for IDs the replica lacks; one still missing was deleted and goes out
  as none). `session.metadata` is read and sent only when some service has a hook. Proxies
  that predate narrowing read `url` and `secret` and ask about every request of the service, so they check more, never
  less. Every field must be in the `/resolve` 200 schema or it is stripped.
- **Upgrades.** The migration turned each project service's old `hookUrl`/`encryptedHookSecret` into a saved hook named
  `<service>-hook` (suffixed on a clash) with no narrowing. Inline services minted before the upgrade still carry those
  columns, and resolve sends that hook (`id` = the service's, `name` = `<service>-hook`, every request) until the
  session ends. On a project service the old columns are never read. They stay this release for pods on the previous
  release during a rolling deploy; the next release's migration drops them, together with the inline secret cleanup
  that nulls `encryptedHookSecret`.

## Transformations

Two child tables, `agent_vault_service_custom_headers` and `agent_vault_service_substitutions`. "Custom
header" is the name in every layer; unqualified "header" means the credential's own.

- **There is no unique index on name or placeholder, and there must not be.** A rename that swaps two rows
  emits the two UPDATEs in sequence, so `UNIQUE (serviceId, lower(name))` fails the first against the
  second row's current value. Uniqueness is the list-level refine plus the service row lock. Adding an index
  needs deferred constraints or delete-then-insert.
- The proxy writes substitutions, then custom headers, then **the credential last**, so nothing can
  overwrite the credential. A path substitution rewrites the path after the policy check, so a restricted
  service re-checks it.
- Stored rows **and the credential** are read inside the transaction, after the service lock. Outside it two
  concurrent PATCHes both pass the ownership check and the loser's writes no-op.
- A refusal after substitution must never quote the path: by then it carries the real credential, and the
  error text is both the 403 body and the log line.
- A PATCH replaces the whole list. Omitting a row's `value` keeps what is sealed; every other field
  replaces.

## Response masking

`responseMasking` (jsonb on the service row, HTTP and MCP only, inline services too) names presets, RE2 patterns and
JSON keys whose matches the proxy replaces with `[MASKED]` in response bodies. NULL masks nothing; a rule set naming
nothing is refused rather than stored. Rules live in `agent-vault-response-masking-schemas.ts`.

- **Masking fails closed, end to end.** A proxy that masks says so in resolve's `capabilities`
  (`AGENT_VAULT_PROXY_CAPABILITY_RESPONSE_MASKING`). For any proxy that didn't, `withResolvedResponseMasking` sends a
  masked service with `allowedMethods: []`, which every released proxy since v0.43.133 refuses every request on, and
  with a passthrough credential and no custom headers or substitutions, since v0.43.132 has no `allowedMethods` and
  would otherwise forward the request with the admin's credential. Never use `personalValuesMissing` for this, because
  proxies before v0.44.9 ignore it and its refusal tells the agent to set up a credential. The services list tells the
  agent the refusal means the CLI needs upgrading. A masking proxy gets `responseMaskingUnavailable` for a stored value
  that doesn't parse. Any new path that sends a service to a proxy goes through it. The proxy refuses a text response
  it can't mask (too large, an encoding it can't decode) and passes through any response whose Content-Type isn't a
  text type.
- **Presets are expanded on the server.** Resolve sends `{ patterns, jsonKeys, cardNumbers }`, so a proxy that masks
  at all masks every pattern preset, including one added after its release. Card numbers are the exception: they need
  a Luhn checksum, so the proxy finds them itself when `cardNumbers` is set. Patterns are validated with `re2` and then
  refused if they use syntax node-re2 rewrites but Go doesn't accept (`goIncompatibleSyntax`), so a pattern that saves
  also compiles in the proxy; one that doesn't makes the proxy refuse the service. They must also compile under the
  512 KiB RE2 cap, which the managed MCP gateway relies on (see Managed MCP gateway). The cap is checked on patterns
  being added, never on ones a service already has: a create's schema checks every pattern (`patternError`), and an
  update's schema skips it so `updateService` can check only the added ones (`findTooComplexAddedPattern`). The form
  resends every stored pattern on each save, so refusing a stored one would block every edit to that service.
- **An update replaces the whole rule set**, so `presets`, `patterns` and `jsonKeys` are each required in
  `responseMasking`: a part left out would otherwise clear what it masked.
- The rules are not secret and the audit log records them whole.

## Variables

A global variable is a key and a sealed value on the Agent Vault project, so every bundle's services share one set
and global keys are unique per project (personal variables are covered under Member-provided values). A service uses
one as `{{KEY}}` in its token, username, password, a custom header value or a substitution value. Nothing else takes
one: a host pattern, method or path decides what a service can reach, so it stays literal. An OAuth variable holds a
sign-in rather than text and is never expanded into a field; see [OAuth variables](#oauth-variables).

- **Variables are being retired, so don't add a new way to create or reference them.** `createVariable` refuses a
  text variable, global or personal, in a project with no text variable of any owner
  (`AGENT_VAULT_VARIABLES_RETIRED_MESSAGE`), so only projects that already use them keep adding them. It refuses an
  OAuth variable in a project with no OAuth variable the same way (`AGENT_VAULT_OAUTH_VARIABLES_RETIRED_MESSAGE`):
  a service signs in on its own instead. Existing variables, references, edits and deletes must
  keep working. Messages and UI copy point to entering values on the service or in personal values, never to a
  variable.
- **Sealed text names a variable by id, `{{<uuid>}}`, never by key.** The key form exists only at the API
  boundary: a service write maps keys to ids before it seals (`toStoredVariableReferences`), reading the
  primary, since a variable created a moment earlier may not be on a replica yet. So a rename is one row.
- The variable list and its Used By rows read the primary too.
- `agent_vault_service_variable_references` holds a row per field per variable. It drives Used By, the delete
  refusal, and the keys the service sheet lists under a stored value. **Resolve does not read it**: it pulls
  the ids out of the decrypted fields, so a service saved mid-poll can never leave the two describing
  different versions of a field.
- **The rows are read off the stored text, never off the request**: `findStoredVariableIds`, kept to the
  project's own variables, which is exactly what resolve expands. Nothing in the database can compare the
  rows with sealed text, and an id with no row is a variable the delete refusal lets go while a service still
  sends it. Any new path that seals a service field derives its rows the same way. Resolve expands only the
  session project's variables. The one row not read off text is an OAuth variable credential's, which has no sealed
  text (see [OAuth variables](#oauth-variables)).
- **A variable delete and a service save meet on the variable row**: the delete locks it `FOR UPDATE`, a save
  locks what it references `FOR SHARE` (`insertReferenceRows`). Create serialises on a per-project advisory lock;
  the global-key partial unique index is the backstop.
- A stored value never comes back in any form, a lone `{{KEY}}` included. The sheet lists the keys a stored
  field uses under the field and keeps the field masked until it is retyped. Settled: putting a lone
  reference back in its field made it the one stored field that shows, and left a field mixing text with a
  reference looking like it used none.
- A save rebuilds the rows of each value it seals: both credential fields whenever the secret is written, since
  a kept basic half is sealed again with it, and each header or substitution whose value arrived. An omitted
  value keeps its sealed text and its rows, and a dropped header or substitution takes its rows through the
  foreign key.
- Only text that arrived is mapped from keys to ids. A kept basic half is already stored text, and one saved
  before variables existed has to keep reaching the host as it was, braces included.
- A credential update merges against the service read before the lock, so under the lock it re-reads the row
  and returns a 409 if the type changed, or, for a partial basic update, the sealed secret did. Otherwise the
  half left out is written back stale, and its rows describe text that is no longer sealed. That first read is
  on the primary (`findByIdInAccessBundle`): a replica still behind the previous save would 409 the next one.
  An `ssh-key` update that writes no secret (a port edit, or `certificate: null` with none stored) writes the
  locked row's `credentialConfig`, so `hasCertificate` keeps matching a secret a concurrent save sealed. A
  `certificate: null` that meets a certificate or key changed since the first read is a 409.
- The `variableId` key is `DEFERRABLE INITIALLY DEFERRED`. A project delete cascades to its bundles' services and
  to its variables in one statement, and an immediate check can fire before the service cascade has removed the
  rows, depending on which constraint was created first. The refusal that matters is the one under the variable
  row lock; the deferred key is the backstop and only raises at commit. Deleting a bundle keeps its variables.
- `accessBundleId` on `agent_vault_variables` is a dead column kept for one release; nothing reads or writes it.
  Older variable audit events still carry `accessBundleId` and `accessBundleName`.
- Every `{{...}}` in a value must be an existing, well-formed key, or the save fails. A malformed one is
  refused without quoting it, because the text was cut from a secret. Placeholders and header prefixes (the
  bearer prefix and custom header prefixes) can't contain double braces, which would read as a reference the
  proxy never fills in. A service saved with braces there before the rule still resolves, but its next save
  has to drop them; that is intended, not something to grandfather. A variable's own value is sent as is and
  never expanded again, which is also how a service sends a literal `{{`.
- **A value takes at most 3 references** (`AGENT_VAULT_MAX_REFERENCES_PER_FIELD`), and a repeat counts each
  time: repeating one short reference is what fills a field in to millions of characters. The field schemas
  refuse a fourth with a 422, and the service sheet checks the same limit before it saves.
- **That limit is the only bound on a filled-in field**: what was typed plus three 8,192 character values,
  about 32K characters, and nothing measures a field filled in. Settled over an exact 8,192 cap, which every
  service save and value change had to measure against other rows' current values, so two of them measured
  before the bundle lock and together pushed a field past it. Closing that under the lock would have meant
  decrypting every field that uses the variable inside the transaction.
- Resolve reads variable values on a replica, then asks the primary for any id the replica lacks, since each
  query can land on a different replica. An id with no variable behind it on either stays as text and is
  logged rather than dropping the service, which would also drop the service's method and path restrictions.
  Values saved before variables existed hold no id tokens, so they pass through untouched.
- Global variables take the `agent-vault-variables` subject, reads included, and only the admin role holds it. Without
  its `read`, the bundle read leaves each service's `variableReferences` out (left out, not empty, since an empty list
  would claim they use none). Used By on a global variable lists the services of every bundle, which is right only
  while every role that can read variables reaches every bundle. Every value is sealed and no response but the value
  route (`read-value`) returns one. That route is a GET with no-store headers and one audit event per read.

## Member-provided values

An admin can leave a credential field to each member: the bearer token, either half of a basic credential, or an MCP
service's OAuth sign-in
(`memberProvidedFields` on the service, named like variable references: `credential-value` is a token or a password,
`credential-username` a username). Custom header and substitution values can't be member-provided yet. The personal
value tables already carry the reference tables' target columns, but adding them still needs the service's check
constraint and the API's field enum widened. Each actor saves their own **personal values** for the service, one row
per field, and a session uses the values of whoever it belongs to, or on a user's behalf that user's. Every actor,
admins included, also keeps **personal variables**, rows of `agent_vault_variables` with an owner, that only their own
personal values can reference.

- **`memberProvidedFields` is NULL, never `{}`, for a credential the admin sets in full**, like `allowedMethods`. The
  service's sealed secret holds only the admin's fields, so a bearer token left to members stores no secret at all
  and `encryptedCredential` is NULL. Code that reads `encryptedCredential` NULL as passthrough has to check
  `memberProvidedFields` first.
- **One variables resource, two scopes.** `scope` on `/agent-vault/variables` (`global` or `personal`) picks the list
  and is required for a new one; a list without it returns everything the caller can see (their own, plus the global
  ones for an admin), and the service sheet's picker asks for `global` explicitly. Every variable read and lock by
  key or for a list takes an owner (`null` for global), so a global lookup never matches a personal key, and resolve
  expands each kind only against its own. The by-id reads and locks take any owner, and the service checks it. By id,
  a variable the caller may not act on is a 404, never a 403: someone else's personal one, and a global one for a
  member. Global keys are unique per project (500 cap), personal ones per owner (100 cap), each enforced by a partial
  unique index plus an advisory lock per project or per owner.
- **Everything personal is scoped to the caller, never to an id the caller sends.** No route that reads or writes
  personal values or variables names another actor, so an admin can't list, read or set anyone else's variables or
  values. Two on-behalf-of routes name a user: minting, to use their values, and the access bundle list, to report
  which of the user's services still need setup (see [Sessions on behalf of users](#sessions-on-behalf-of-users)). The
  owner is a user or a machine identity (`ownerOf`); the UI only covers users for now, but resolve and the API already
  work for an identity's own sessions.
- **Resolve fills member fields last**: the admin's fields are expanded against global variables first, then each
  personal value against the personal variables of the member it belongs to (the session's owner, or the user an
  on-behalf-of session acts for) only, so neither is ever expanded twice and a personal `{{KEY}}` can't reach a global
  variable. A service whose member hasn't set every member-provided field goes out with `personalValuesMissing: true`
  and a passthrough credential. The proxy refuses it with a 403 from current
  CLIs; an older proxy that ignores the flag forwards it with the service's custom headers and substitutions but no
  credential, never the admin's.
- **A save is a PATCH**: a field sent replaces that field's saved value, a field left out keeps it, and every
  member-provided field must be set once it's applied. The save takes the service row `FOR SHARE` and re-checks
  the fields it validated against, so an admin changing them either waits for it or makes it 409. It also takes
  whatever grants the caller's reach `FOR SHARE`: their grants on the service or a bundle that holds it, or for an
  admin without one, their admin role rows. A revoke, removal or demotion then either waits for the save and clears it, or lands first and
  the save 404s.
- **A service update deletes only the values that no longer apply**, in the same transaction that writes the
  service row: a credential type change deletes every member's values for the service, and taking a field back
  from members deletes that field's. Adding a member-provided field keeps what members saved, and they add only
  the new one.
- **Losing a service through Agent Vault clears what an actor saved for it** (`clearPersonalValuesAfterRevoke`): a
  value stays while its owner reaches the service through a grant on the service or on any bundle it is in, or is an
  admin. It runs on a bundle or service revoke, on removal from the project, on leaving it, and on a demotion from
  admin, for the actors named and the members of a named group, after that change is written. It takes the project's
  `ClearAgentVaultPersonalValues` advisory lock last, after those writes, so of two changes that each leave the
  other's access in place (a demotion and the revoke of the last grant) the second checks against the first once
  committed. It skips anyone who still reaches the service through another bundle or a grant of its own, and anyone
  who is still a project admin, since an admin reaches every bundle. Platform paths run it too: removal from the project through the generic
  membership routes, leaving or deleting a group, and org exit (see [The project](#the-project)). A lapsed temporary
  role and a role change through the generic routes don't, so values can outlive the grant there and return with a
  later one. They are only ever the same actor's, and resolve still checks reach. Deleting a personal
  variable also clears the owner's values on bundles they no longer reach, which otherwise would hold the variable in
  place with nothing able to edit them. Personal variables survive all of this, and their Used By lists only the
  services the owner still reaches.
- Personal variables follow the global variables' reference rules: sealed text names them by id, a reference row
  per personal value (`agent_vault_personal_value_references`, a deferred foreign key), the delete takes the variable
  row `FOR UPDATE` and a personal values save takes the rows it references `FOR SHARE`. The save takes them before
  its own value rows, because a delete on a bundle the owner no longer reaches goes on to delete values, so the
  other order deadlocks. Used By on a variable reads both reference tables; any one variable only ever appears in
  one of them.
- **The API calls them personal values**, the UI's word: a sub-resource of the service
  (`PATCH`/`DELETE .../services/:serviceId/personal-values`), always the caller's own, with no collection route.
  Reads ride along: the bundle read puts the caller's status on each service (`personalValues`, null when nothing
  is member-provided), and the bundle list gives `servicesRequiringSetup` (`{ id, name }`) per bundle plus a
  `requiresSetup` filter for the sidebar and banners (`false` is the rest of what the caller reaches). Both count
  every bundle the caller reaches, because an admin can start a session on one they were never granted. A
  `granted` filter keeps only the bundles granted to the caller (`false`, only the ones an admin reaches by role).
  The sidebar asks for `requiresSetup=true&granted=true` and reads the count, so an admin isn't nagged in the nav
  about bundles they reach only by role, while the page's banner and badges still show them.

### An OAuth sign-in left to members

An HTTP or MCP service's OAuth sign-in can be member provided (`memberProvidedFields: ["credential-value"]`), like a
bearer token. Each member's connection is their personal value for `credential-value`: the sealed
`{ accessToken, refreshToken, clientSecret }` in `encryptedValue` and the rest of a `TAgentVaultOauthConfig` in the
nullable `oauthConfig` column, which only these rows fill. Reads return the connection's status as `oauth` on that
field's entry in `personalValues.fields` (null on every typed value), not beside the fields, so whether the field is
set and how its connection is doing come from the same row.

- **The service row keeps no tokens.** Its `credentialConfig` is a `TAgentVaultOauthMemberConfig` (the MCP server URL,
  null for HTTP, which `isMemberOauthConnectionUsable` compares; issuer, `registration`, an admin-entered `clientId`, and
  `settings`), and `encryptedCredential` is `{ clientSecret }` for an admin-entered
  client with a secret, NULL otherwise. Anything that reads an OAuth service's sealed credential as tokens checks
  `isMemberProvidedOauth` first (and `isVariableOauth`, see [OAuth variables](#oauth-variables)): resolve, refresh, scope reports, tool loading and the admin's reauthorization all do.
- **The save checks the provider and keeps no client** (`prepareMemberOauth`): a server with no OAuth, or with no
  registration and no admin-entered client, fails the save. An HTTP service always has `settings` (from
  `memberOauthSettingsOf`); an MCP service gets them only once a save sends a settings field, and until then each
  member's sign-in discovers from the server URL as before. Members' sign-ins always finish on Infisical's callback, so
  `redirectUri` and tokens are refused for them, in the route schema and the service. A guessed `/register` is probed by registering a client
  that is then left unused, so a save can create clients at the provider. Each member's sign-in registers its own
  client, as an admin's reauthorization does, or uses the admin-entered one.
- **A member signs in through the same authorization routes with `personal: true`**, which needs only bundle Read and
  a service that leaves sign-in to members. With `settings` stored (always for HTTP, which sends no `serverUrl`) the
  start goes through `startMemberSettingsSignIn`. The record carries `personal`, and a claim refuses the wrong intent both
  ways, so a member's sign-in never becomes the service's credential and an admin's never a personal value. The claim
  goes through its own hidden route, `POST .../personal-values/oauth-connection` with `{ authorizationId }` (the
  public PATCH takes typed values only), which re-checks under the service lock that the
  server, config and client secret are the ones the first read saw, and 409s otherwise.
- **Whatever the tokens are bound to clears every connection in the update's transaction**: the server URL, the
  issuer, the client (id, registration mode, or a new secret), the sign-in settings (`oauthServiceSignInFingerprintOf`,
  which leaves out scopes and the client name), the credential type, or switching back to shared. The
  update's audit event records `personalValuesCleared`. An admin-entered client's stored secret is never kept across a
  change of issuer or of where its token endpoint is (`isServiceOauthClientChanged` in `memberOauthChangeOf`): the
  save is refused until the secret is sent again. A save without a credential that would move a
  member-provided service off the server its members' sign-in is bound to (a concurrent save changed it) 409s. Revoke, removal and demotion clear them like any personal value.
- **Refresh and scope reports run on a token holder** (`serviceTokenHolder` or `personalTokenHolder`), so a member's
  token gets the same compare-and-swap and jsonb merge as a service's (`agent-vault-oauth-token-dal-fns.ts`). The
  personal lock is keyed by service and owner, not row id, because a reconnect replaces the row; a refresh racing a
  reconnect loses its swap. The proxy's `credential-refresh` and `missing-scopes` carry the session, so the owner is
  `personalValuesOwner(session)`, the user an on-behalf-of session acts for.
- **Resolve reads the owner's values once**, before the refresh phase, so a member's lazy refresh shares the 4 second
  budget with the services' own. A connection that needs reauthorization reads as not set up (`isConfigured` false,
  `personalValuesMissing` in resolve), so the sidebar count and the OBO bundle list include it.
- **Resolve marks every service with `memberProvided`**, which current CLIs use to tell the agent a rejected credential
  is the member's to fix. Older proxies ignore it.

## Skills

A skill is an Agent Skills folder (`SKILL.md` plus files) kept per project and added to bundles. When an agent
starts, the CLI fetches the session's skills from Infisical once, with the session token, and installs them in the user's home
(`~/.agents/skills/<name>`, linked for Claude Code and Hermes, or `--skills-dir`), where they stay after the run.
There are no live updates: a running agent keeps what it got until it restarts, and nothing on the server removes
an installed copy.

- **Files change through `PATCH /skills/:skillId`** (`updateSkill`), which saves them as a new version; there is no
  `POST /skills/:skillId/versions`. The version routes are only list, get one, and restore.
- **The name comes from the latest version's `SKILL.md`.** An update whose `SKILL.md` names something else renames
  the skill in the same transaction (409 if the name is taken) and writes an `agent-vault-skill-rename` audit event
  beside the version event. A restore never renames: if the old `SKILL.md` names something else, only the value on
  its top-level `name:` line is rewritten to the current name (`replaceSkillHeaderName`) and the files are
  re-validated, re-hashed and re-sealed, so the stored `SKILL.md` always agrees with the skill row. A restore that
  meets a rename made after it read the name is a 409, not a rename back. The description is the latest version's,
  stored on the skill row; a restore re-reads it from the files and keeps the current one if that old `SKILL.md` no
  longer parses.
- **The server is the authority** on validation (`agent-vault-skill-fns.ts`): the limits, the paths and the YAML
  header. The upload body limit is 2 MB and the schema caps content only at that, so an oversize file in a request
  of up to about 1.5 MB of file content (base64 adds a third) gets the 400 that names it; a larger request gets
  "Request body is too large". The header is parsed with `JSON_SCHEMA` (no custom types; aliases are harmless under it and the 4 KB cap).
- **Paths must install on every OS:** relative, at most 255 characters with no part over 255 UTF-8 bytes, no
  `.`/`..`/empty parts, no backslash, control character, lone surrogate or `: < > " | ? *`, no part ending in a dot
  or space, no Windows device name (`CON`, `COM1`, `nul.txt`...), and no path that is also a folder of another.
  Duplicates compare by NFC plus lowercase.
- **A version's `sha256` is over the canonical JSON** (files sorted by UTF-8 path bytes, which is Go's string
  order, `{ path, mode, contentBase64 }`, content re-encoded). The CLI recomputes it from the files and refuses a
  mismatch, so the serialization is a contract with the CLI.
- Files are one sealed blob per version (project `SecretManager` key), encrypted before the transaction. Update
  and restore lock the skill row, so version numbers are unique, the unchanged check is authoritative, and an
  update racing a delete gets a 404. An update may send `baseVersion`, the version its edits started from; if the
  latest version under the lock is a different one, it is a 409 so a stale editor can't silently overwrite a newer
  version (an unchanged update still answers `unchanged: true`). Restore takes no base. The newest 20 versions
  are kept. An update or a restore whose files match the
  latest version writes nothing and answers `unchanged: true` with that version, and records no audit or PostHog event.
- Reading one version's files (`GET /skills/:skillId/versions/:version`) writes an `agent-vault-skill-version-view`
  audit event (data-access class). So does `GET /skills/:skillId`, which returns the latest version's files with the
  skill (for that version); the list routes return no files and write none.
- **`GET /session/skills`** returns the latest files of every skill on the session's reachable bundles (the same
  intersection as the services) and of the skills it lists or was sent with (see
  [Skills a session lists or sends](#skills-a-session-lists-or-sends)), sorted by name, read from the primary. The CLI calls it through the proxy at the
  proxy's Infisical host, or directly behind an older proxy, with `Authorization: Bearer agv_...` and no other credential, so `inject-identity` skips the path and the route
  parses the header itself. Any refusal is a 401, an unknown token included. It shares the owner checks of resolve
  and credential refresh (`$authorizeSessionOwner`), with the org taken from the session's project instead of a
  proxy. A call that returns at least one skill writes one `agent-vault-skills-delivered` audit event
  (data-access class) listing every skill delivered (id, name, version, sha256, the bundle it came through or null for
  a listed or inline skill, and `isInline`), with the session's owner as the actor (a user named as they are now, or
  from the session's snapshot if they are gone) and the session's access bundle when any skill came through it, plus
  one anonymous `Agent Vault Skills Delivered` PostHog event with the count. A call with no skills records neither. Nothing caches; the route uses `readLimit`.
- **`GET /session/skills` also returns the built-in `infisical-agent-vault` skill** (`isBuiltin: true`, left out with
  `includeBuiltin=false`), so an orchestrator that installs skills without `agent-vault run` gets it too. Its file
  is `agent-vault-skill/builtin-skill/SKILL.md`, read beside its loader at runtime (a dedicated `tsdown` copy rule
  ships it to `dist`), with a fixed id and version 1. It is not audited or counted: it holds no project data, and
  every session start would record it. Infisical holds the only copy; the CLI and the proxy keep none. The name is
  reserved: create and update refuse it (`assertSkillNameNotReserved`), and a library skill created under it before
  the reservation is replaced by the built-in in the response.
- **`GET /skills/builtin` serves the built-in skill outside a session** (`getBuiltinSkill`): skill `Read` without the
  bundle reachability filter, since every agent gets it whatever its bundle, not audited, and no `version` in the
  response. The dashboard doesn't show the built-in skill; the docs point readers to this endpoint and to the copy
  `agent-vault run` installs.
- Skills use the `agent-vault-skills` CASL subject. Members keep CASL `Read`, narrowed by reachability
  (`getAccessBundlePermission`): they see only skills granted to them on their own or in a bundle they can reach,
  each with only those bundles (`isGranted` says which they hold on their own), and only the latest version's files.
  Deleting a skill deletes its grants. Anything else, an unreachable bundle's skill list included, is a 404.
  Listing versions checks `Edit`, so it is admin only. Creating, updating, restoring and deleting are admin only. Adding a skill to a bundle or removing it needs `Edit` on access bundles and `Read` on skills, and a
  bundle holds at most 25 skills (`AGENT_VAULT_MAX_SKILLS_PER_BUNDLE`, checked under the bundle lock). A project
  holds at most 250 skills (`AGENT_VAULT_MAX_SKILLS`, checked under a per-project advisory lock on create).

## Credentials at rest

- The KMS cipher pair is project-scoped (`KmsDataKey.SecretManager`) and built once per resolve.
- `credentialType` is a column and `credentialConfig` the plaintext half (header name, prefix), so a list page
  renders without a decrypt. The column has a CHECK constraint, so a new credential type needs a migration that
  drops and re-adds `agent_vault_services_credential_type_check`. For basic, the username is sealed with the
  password: some APIs put the whole key in the username.
- A service update is a patch. `AgentVaultCredentialUpdateSchema` makes every field optional and
  `mergeCredential` overlays what arrived. Never reuse `AgentVaultBearerConfigSchema` on that path: its
  `.default()`s would reset an omitted `headerName` to `Authorization`.
- The sealed secret has three write states: a value re-seals, `null` clears it (passthrough), `undefined`
  leaves it alone. `$decryptCredential` reads NULL as passthrough, so a bearer row that lost its secret would
  silently stop attaching a credential.

## OAuth credentials

`agent-vault-oauth/`. Infisical is the OAuth client and does discovery, registration, the code exchange and refresh;
the proxy only ever receives the access token. HTTP and MCP services both have their own sign-in or use an OAuth
variable (see [OAuth variables](#oauth-variables)), or leave the sign-in to members.

- **A service's own sign-in keeps its settings** (`credentialConfig.settings`, a `TAgentVaultOauthServiceSettings`,
  the same shape as an OAuth variable's), so a save can carry them before anyone signs in. Such a service is stored
  not connected (`toServiceOauthNotConnectedConfig`: no tokens, `encryptedCredential` `{ clientSecret }` or NULL), and
  anything that reads the sealed credential as tokens checks `isServiceOauthNotConnected` first; resolve reports it in
  `personalValuesMissing` and the proxy refuses it with `credentialNotConnected`. An MCP service connected before
  settings were kept has none, and `serviceOauthSettingsOf` derives them. An MCP service's settings never carry
  `serverUrl`, since it discovers from its own (`signInSettingsForService`).
- **A save that changes what the tokens belong to disconnects the service** (`prepareOwnOauth`): the provider, the
  issuer, the client or the MCP server, as `oauthServiceSignInFingerprintOf` compares them. Scopes, the client name
  and the redirect URI keep the tokens. An MCP server URL counts even with a provider set up by hand. A change of
  client, or of where its token endpoint is or is found (a discovered provider's `serverUrl` and `issuer`, an MCP
  service's own server URL), also drops the stored client secret (`isServiceOauthClientChanged`), in a save and in a
  dashboard sign-in from the form (`storedServiceSignIn`), so it is never sent to another provider. The not-connected
  state and the settings are re-checked under the bundle lock (`sameServiceOauthSettings` in
  `reconcileWithLockedRow`), so a concurrent sign-in or edit 409s rather than being overwritten. A sign-in started on
  the service's own route also 409s when another sign-in, import or save connected the service after it started
  (`serviceAuthorizedAt`), so an older one never replaces newer tokens. When it completes, it keeps the client secret
  saved on the service at that moment rather than the one it started with (`withSavedClientSecret`), unless it was
  started with a secret of its own or completed at another issuer than the connection's (which sent no saved secret,
  and so keeps none), so a secret changed while it was open is never put back and a secret is never stored against an
  issuer it wasn't sent to. A save that reseals the
  stored secret 409s when the locked row's secret is no longer the one it read (`reusesStoredSecret`), for the same
  reason.
- **Imported tokens need a provider set up by hand** (`describeServiceOauthImportProblem`), since refresh needs a token
  endpoint, a client and an issuer that only a sign-in would otherwise supply.

- **The tokens live on the service row**, like every other credential, unless the sign-in is left to members (see
  [An OAuth sign-in left to members](#an-oauth-sign-in-left-to-members)): the non-secret half (endpoints, client,
  scopes, status, expiry, token hash) in `credentialConfig`, `{ accessToken, refreshToken, clientSecret }` sealed
  in `encryptedCredential`. Each service has its own client, used only with the issuer it was registered at.
  Reauthorizing registers a fresh client, since the server may have dropped the old one and the sign-in would then
  die on its page; only a client entered by hand is kept, and the stored one is the fallback when registration
  fails. Scopes carry over only at the same issuer.
- **Refresh writes the row, which no other credential does, so it races admin edits.** A refresh is a
  compare-and-swap on `encryptedCredential` and a jsonb merge of only the token keys, so an admin who reauthorized
  meanwhile keeps the newer tokens. An admin edit that keeps the tokens writes `credentialConfig` from the row read under the lock, so a
  refresh that landed first is kept. A scope report (`missing-scopes`, its own route because it never
  refreshes) changes only the config, so it passes that compare; the refresh's UPDATE keeps `needs-additional-scopes` in SQL rather than in the WHERE, since
  losing the write would drop a rotated refresh token. For the same reason two scope reports can't be told apart by
  the compare, so the report unions `requiredScopes` in its UPDATE (`addRequiredScopes`), never from what it read.
- **A token only goes where the service still points.** `credential-refresh` and `missing-scopes` take the host
  pattern the proxy cached and answer 409 once the service has moved; resolve's lazy refresh is pinned to the host and server URL of
  the snapshot it answers with, and falls back to that snapshot's own token. Both are checked on every row a token
  comes from, since a move can land mid-refresh. A reauthorizing save re-checks the authorization's server URL
  under the bundle lock, and a reauthorization committed since its first read wins with a 409 (a refresh doesn't
  count: it keeps `authorizedAt`). Any other edit that keeps the tokens re-checks under the lock that the server URL
  it writes is the one `credentialConfig.serverUrl` records (set at every authorization), so it can't restore an
  old URL over a reauthorization for another server. `updateService` reads the service once under the lock and
  runs every one of these checks against that row (`reconcileWithLockedRow`); add a new one there, not as another
  read.
- **No network call inside a transaction.** Discovery, registration, the exchange and refresh all run before any
  write. Refresh serializes per service on a Redis lock, not a row lock.
- **A pending authorization is Redis only** (10 minutes), with the PKCE verifier and tokens sealed by the project
  cipher. Only its creator can read or complete it (anyone else gets a 404), so an authorize link sent to someone
  else can't capture their account. The creator is the record's `actor { type, id }`, matched on both; a record
  without one reads as the user in `actorUserId`. A personal sign-in still needs a user. A machine identity can start an
  OAuth variable's sign-in, or a saved service's through `POST /services/:serviceId/authorizations`, but only with a
  `redirectUri` in the settings, since its end user finishes at the identity's own callback
  (`.../authorizations/complete`). A sign-in for a saved service records its fingerprint, and completing it after an
  edit changed what the tokens belong to is a 409. It is single use: a save validates it, then claims it by deleting the Redis
  record, and only the save whose delete removed it proceeds. A save that fails after the claim puts the exact
  stored value back with its remaining TTL, so it can be retried; nothing runs after commit.
- **Resolve sends an OAuth token in the bearer shape** with `source: "oauth"`, so a proxy that predates OAuth
  injects it unchanged. The header is always `Authorization: Bearer` (the MCP authorization spec), so an OAuth
  credential stores no header name or prefix and its input is `authorizationId` (alone: settings, client and tokens beside it are refused), `variable` (an OAuth
  variable's key), the service's own settings with optional imported tokens, or, when members sign in, `memberProvidedFields` with the provider settings (optional on MCP) and an optional admin-entered `clientId` and `clientSecret` (an MCP service without settings may send `registration: "dynamic"` instead). Resolve refreshes a token that expires before the next poll; the proxy calls
  `credential-refresh` after an upstream 401. A failing provider never fails resolve for other services: it costs
  that service a stale token and a `lastError`. A refresh error that means the login is dead (`invalid_grant`, a
  dropped client, providers' own revoked or expired refresh token codes: `isDeadLoginError`) moves the service
  to needs reauthorization, so it isn't retried every poll. `isClientRefusedError` picks out the refusals of the client
  itself (`invalid_client`, `unauthorized_client` and providers' names for them): for a member's connection through the admin's own OAuth app, the
  message says reconnecting won't help and a project admin has to update the app. Any token type but a proof-of-possession one (DPoP, MAC,
  PoP) is sent as a bearer token, since servers may name their own (Slack's is `user`).
- **Both proxy calls answer well inside the proxy's 15 second timeout.** Resolve waits 4 seconds in total for its
  refreshes and sends the stored token for any still running, which finish in the background. Token requests (the
  `invalid_target` retry included) share one 7 second budget. Resolve's refresh waits about 3 seconds for another's
  lock; the proxy's refresh after a 401 waits about 10, so it outlasts the holder and gets the new token rather than
  the rejected one. Either then answers with what is stored, and a waiter whose holder failed spends only the time
  left before 13 seconds on its own request. Keep that under the proxy's timeout.
- **Neither refreshes nor resolve are audited.** Connect and reauthorize are recorded by the service create and
  update events, which carry `oauthIssuer` and `oauthScopes`, `oauthVariable { id, key }` instead for a service
  using an OAuth variable, or the settings' server URL, token endpoint and scopes for one not connected yet. A
  service's sign-in finished through `.../authorizations/complete` records `agent-vault-service-oauth-connect`. A variable that gets tokens records `agent-vault-oauth-variable-connect` (`method`
  `sign-in`, `reconnect` or `import`, success only).
- **Non-conforming servers are supported through fallbacks**, each recorded in `compatibility`. A fallback may
  relax what a server must advertise, never a check that stops mix-up or token theft: the issuer must match (a
  trailing slash aside), the protected resource must be the server's own origin, and `iss` is checked whenever it
  arrives (by origin only for an OAuth variable set up by hand with no issuer; see [OAuth variables](#oauth-variables)). Parameters added to every request for a known provider are not fallbacks and are not recorded:
  `buildAuthorizeUrl` sends Google (`accounts.google.com`) `access_type=offline` and `prompt=consent`, since Google
  ignores `offline_access` and issues a refresh token only for those.
- **Every scope is an RFC 6749 scope-token** (`isOauthScopeToken`): the proxy's reports are refused otherwise, and
  scopes from metadata, challenges and token responses that aren't are dropped. A space would split the `scope`
  parameter and a NUL fails the jsonb write. A granted `scope` splits on spaces only, since a comma is legal inside a
  token; GitHub-style `repo,gist` splits on commas only when every part was requested (`scope-comma-separated`).
- **Error text never contains a token.** Provider text is bounded and stripped before it reaches `lastError` or a
  response, and outbound URLs are logged through `sanitizeUrlForLog`.
- **Provider data never throws or fails a write.** Every provider string that can reach a message, a log,
  `lastError` or an authorization's `error` goes through `normalizeProviderText`, and `writeStatus` normalizes
  `lastError` again. Values stored as sent (client ID, endpoint URLs, tokens) must be printable ASCII, and
  `expires_in` outside 1 second to 1 year counts as no expiry.
- **Token requests are never retried by the HTTP client.** Codes are one-use and refresh tokens can rotate. Only
  the explicit `invalid_target` fallback retries them, inside the same request deadline.
- **Known gap: scopes only grow.** Reauthorizing at the same issuer asks for every granted and required scope, so
  a scope an agent's call reported (`missing-scopes`) sticks for good. There is no way to drop one requested scope
  or reset to the server's defaults short of deleting the service; a follow-up should add both.
- **Known gap: a Bearer token MCP service only gets the 401 rewrite.** The proxy turns its upstream 401 into a
  502 so the agent doesn't start its own sign-in, but a `403 insufficient_scope` reaches the agent unchanged, as
  for HTTP services, and an MCP client may start its own OAuth on it (the TypeScript SDK's `onInsufficientScope`
  defaults to `reauthorize`).

## OAuth variables

A global variable with `type: "oauth"` holds an OAuth sign-in instead of text, so one sign-in can serve any number of
HTTP and MCP services, and a customer's backend can keep one per end user of its own app. A service names it with the
credential `{ type: "oauth", variable: "KEY" }`. The variable gets tokens from a sign-in (the dashboard popup, or a link
from `POST /variables/:variableId/authorizations` that the customer's own callback finishes through
`.../authorizations/complete`) or from an import (`tokens` on create or PATCH). Pure helpers live in
`agent-vault-variable/agent-vault-oauth-variable-fns.ts`.

- **`oauthConfig` is `{ settings, connection }`** (`TAgentVaultOauthVariableConfig`). `settings` is what the caller set:
  a `serverUrl` to discover from, or `authorizationEndpoint` and `tokenEndpoint` set by hand, plus client, scopes,
  `resource`, `clientName` and `redirectUri`. `connection` is the non-secret half of the last sign-in or import, in the
  `TAgentVaultOauthConfig` shape the refresh code already reads. `encryptedValue` holds the sealed
  `{ accessToken, refreshToken?, clientSecret? }` and is **NULL until the variable is signed in**: not connected means a
  NULL value, never a status written beside it. The `agent_vault_variables_*_check` constraints keep `oauthConfig` on
  exactly the OAuth rows, a value on every text row, and OAuth rows global. The client secret is sealed with the tokens,
  so it arrives only with a sign-in start or an import.
- **Global only, and the type is fixed at create.** A personal OAuth variable is a 400, and personal values can only use
  their owner's personal variables, so they never reach one. A string `value` on an OAuth variable is a 400: its tokens
  change only by a sign-in, an import, or a disconnect (`value: null`). A text variable refuses `oauth`, `tokens` and
  `value: null`. Renames are allowed, since services hold the id.
- **It counts toward the 500 global variables** and is created through `createVariable` (advisory lock and cap).
- **Never in text.** A service field's `{{KEY}}` naming an OAuth variable is refused at save with a 400 that points to
  the OAuth credential. Resolve's text expansion reads text variables only (`findValuesForResolve`), so an id naming
  an OAuth variable stays unresolved even if one got through. The sheet's autocomplete asks `GET /variables?type=text`.
- **Tokens are write-only.** `GET /variables/:id/value` on an OAuth variable is a 400, after the 404 and permission
  checks so it reveals nothing more. Responses carry `toOauthVariableView` only.
- **Any sign-in field change disconnects** (`OAUTH_VARIABLE_SIGN_IN_FIELDS`: server URL, issuer, either endpoint, client
  ID and so registration mode, auth method, resource). The update sets `encryptedValue` and `connection` to NULL, client
  secret included, so the secret must be sent again with the next sign-in. Scopes, `clientName` and `redirectUri` only
  shape the next sign-in. An edit that keeps the tokens leaves `encryptedValue` alone and writes the connection the
  locked row holds (`oauthUpdateOf`), so it never undoes a refresh.
- **Imports are stored as given**: no validation refresh, which would rotate the caller's own copy (GitHub then revokes
  both). The first use tells whether the provider accepts them. Only a variable set up by hand takes an import
  (`describeOauthVariableImportProblem`), since refresh needs its endpoints and client.
- **A sign-in record carries `variableId`**, the redirect URI it was started with (the variable's `redirectUri`, else
  Infisical's callback page; a machine identity must have a `redirectUri`, since the dashboard callback completes as a user), the actor, and `variableSettingsFingerprint` (`oauthVariableSettingsFingerprintOf` over
  the sign-in fields). Starting needs `edit` and `read` on variables (the completion returns the variable), or `create` when it starts with the variable's create
  (`signIn`). With `edit` and no `read` it is a 403 before any registration or link. Discovery that only guessed the endpoints, or found metadata naming another issuer, sends nothing to them
  (no registration, no authorize URL) and answers `manualSetupRequired` with a `prefill` for the caller to confirm. A
  variable set up by hand with no `issuer` records only its authorization endpoint's origin as the issuer, so its record
  carries `issuerOriginOnly` and a callback's `iss` must have that origin (Keycloak issues from a path under it); no
  `iss` passes. Records from before the rename carry `issuerUnchecked`, read the same way. A variable that names no
  scopes asks for what the server's challenge or protected resource lists, never the authorization server's whole
  `scopes_supported` (that list covers every API it protects, admin scopes included), and with none of those it signs
  in with no `scope` parameter, as a service's own does;
  a variable set up by hand must name a scope. A dynamic registration happens on every sign-in,
  as for a service's own, and sends the variable's `clientName` (default: the project's name) and the record's redirect
  URI.
- **Every finished sign-in writes straight into its variable**, from the public complete route and the dashboard's
  hidden `/oauth/authorizations/:id/complete` alike, and a service save refuses a variable record. The code exchange
  runs first, outside any transaction, under `AgentVaultOauthAuthorizationCompleteLock` (a second caller gets a 409).
  `writeVariableSignIn` then re-checks `edit` and `read` on variables, locks the variable row, and compares the fingerprint (409
  `AGENT_VAULT_OAUTH_VARIABLE_CHANGED_MESSAGE` on a mismatch) before writing the tokens. The record is kept with its
  sealed fields cleared (`settleVariableRecord`), so completing it again returns 200 and the variable. Right after the
  exchange, before the variable is written, the record is saved authorized with its sealed tokens
  (`keepUnwrittenVariableSignIn`; `isUnwrittenVariableSignIn`, read as pending), so a completion that fails after the
  code was redeemed, its own final record save included, is retried without a second exchange. A `state` whose
  record names another variable is a 400. The public route's statuses are part of its contract: 200 done or already
  done, 400 provider refusal or mismatch with the reason, 404 missing, expired or not yours, 409 in progress or
  settings changed. A failed record keeps the class of its refusal (`errorStatus`), so completing it again answers with
  the same status; a record without one answers 400.
- **The dashboard hides Reauthorize for a variable with an API `redirectUri`**, whose sign-in has to finish at the
  customer's callback. That is UI only: the API lets anyone who can edit variables start one.
- **A service using a variable stores `{ type: "oauth", source: "variable", variableId }`** with `encryptedCredential`
  NULL, so every path that reads an OAuth service's sealed credential as tokens checks `isVariableOauth` (and
  `isInlineTokensOauth` for a session's own service) beside `isMemberProvidedOauth`. The credential can't be combined
  with `authorizationId` or `memberProvidedFields`, and naming the variable takes `read-value` on variables, checked
  before the key lookup (`findOauthVariableForCredential`), since it sends the tokens to the service's hosts as a typed
  `{{KEY}}` sends a value.
- **Every save of that credential rebuilds its reference row from the chosen `variableId`** (`oauthVariableReferenceRow`,
  field `credential-value`, through `insertReferenceRows` and its `FOR SHARE` lock), after checking the variable is
  OAuth. It is the one reference row not read off sealed text, and it is what makes the delete refusal and Used By see
  the service.
- **Refresh runs on `variableTokenHolder(variableId, { serviceId })`**: tokens and connection from the variable row
  (compare-and-swap on `encryptedValue`, merge into `oauthConfig.connection` only), destination from the service row
  (host pattern, server URL, and a 409 `AGENT_VAULT_SERVICE_VARIABLE_CHANGED_MESSAGE` once it no longer names this
  variable, after a status write too). A service that is gone or in another project is a 409
  `AGENT_VAULT_SERVICE_MOVED_MESSAGE`; only a missing or unsigned variable is a 404. The lock is per variable (`AgentVaultOauthVariableRefreshLock`). Resolve reads the session's OAuth
  variables once and refreshes each at most once, through the first service still pointing where its snapshot says,
  trying the next on a 409. Its dead-login and not-signed-in texts name the variable but no page, since a variable
  with an API `redirectUri` is signed in outside the dashboard; a refused OAuth app of the caller's own asks for its new
  client secret. Loading tools sends the token to a URL the admin typed, so when no saved service points there it
  refreshes through `refreshVariableToken` (`variableTokenHolder(variableId, { projectId })`: the same lock and swap,
  no destination), retrying once on a 401 only when no custom header could be the one refused. A rejection reported
  there never marks the variable dead on its own (`rejectionUnvouched`), since a wrong URL would cut off every service
  sharing it.
- **A service whose variable isn't signed in goes out with `credentialNotConnected`** beside `personalValuesMissing`
  (bundle and session services alike), so a current proxy names the cause and an older one still refuses it. The
  services list reads the same variables (`findOauthForResolve`, never decrypted, `oauthVariableSignedInOf`) and marks
  such a service `needs-personal-values` with text that sends it to an admin, not to the member.
- **A shared variable lives and dies together.** A 401 on any service using it refreshes it for all of them, and a
  dead sign-in is dead for all of them. Accepted: the docs say so.

## Session logs

HTTP and MCP records are metadata only (method, host, path, status, decision). Bodies, headers and the query string
are never stored; for an MCP service the proxy reads only the JSON-RPC method and tool name of each call from the
body, and for an Anthropic or OpenAI request only the model and token counts from the provider's response. Database and SSH records are not metadata only: they hold the SQL statements, the SSH commands, piped input (up
to 8 KiB) and output (up to 64 KiB), and any of these can carry a secret, such as a password typed into a statement.
Treat session logs as sensitive data when widening who can read them or adding an export. The agent is hostile
input: nothing it sends may erase or hide its own records, so the proxy logs every request it drops.

- **Bytes go proxy to the bucket to the browser, and S3 is the index.** Infisical stores nothing per chunk and never
  opens one, and seals only the managed MCP gateway's chunks (see Managed MCP gateway). The bucket is default storage (the instance's, `OBJECT_STORAGE_S3_*`) or external storage (the
  customer's, through an AWS connection); both go through the shared layer in `services/object-storage/`, which builds
  `{prefix}/orgs/{orgId}/agent-vault/sessions/{sessionId}/logs/{rev}_{chunkId}.{proxyId}.json.enc` holding
  `IV ‖ ciphertext ‖ tag`. `rev` counts the chunk id's time down, because S3 lists names ascending only.
- **Effective settings come from `toEffectiveSessionLogConfig`**, reached through `getEffectiveSessionLogConfig`
  unless the caller already holds the row. No row plus an instance bucket means on in default storage; no instance
  bucket means a saved `default` row reads as nothing (the row is kept). Writes upsert on `projectId`, because a row
  can exist while the effective settings are null.
- **PAM session recording is a separate product.** The overlap with `pam-session-recording` is deliberate; don't
  share code with it.
- **Keys.** Mint wraps a per-session log key with `kmsDataKeyService.wrapKey` (label `{sessionId}|v1`), even while session
  logs are off. The layout, `sha256(label) || key` under the project data key, must not change: a session can have
  no expiry, so a key wrapped by older code may still need to open. Unwrap only through `openSessionLogKey` or
  `unwrapSessionLogKey` (`agent-vault-session-log-secrets.ts`), so a key copied onto another row is refused. A key
  that won't open turns logs off for that session on resolve: session logs must never break brokering.
- **The AAD is `sha256("{sessionId}|{chunkId}|v1")`**, pinned by one vector in the CLI's
  `session_log_crypto_test.go` and `sessionLogDecrypt.test.ts`, and built for the managed MCP gateway in
  `mcp-session-log-chunk-fns.ts`. Chunk ids are lowercase UUIDv7s because the
  browser rebuilds the AAD from the id in the object name. A change here is a change in all four places.
- **Infisical builds the name and signs it into a create-only PUT** (`If-None-Match: *`, the proxy reads 412 as
  uploaded) with the length and `x-amz-checksum-sha256` signed, so S3 refuses any other body. The `proxyId` in the
  name comes from the proxy's login, and the browser checks every record's `proxyId` against it.
- **A chunk id carries the time of the chunk's last request**, and the proxy never puts requests more than 10
  minutes apart in one chunk, so a date range lists from 11 minutes past its end and stops at the first chunk whose
  last request is before its start. The upload link is refused when the id's time is more than a second off
  `endedAt`, and when the body still carries `iv` (CLIs from before the IV moved into the object).
- **Reads list only the current storage, bucket and prefix**, so changing any of them hides older logs until it is
  switched back. Off hides logs too, so Infisical doesn't read the bucket while logs are off (every read is a billed
  S3 request): reads return `disabledReason` and no chunks. One LIST per request, never a loop, so a folder full of
  other files can't make a request walk the bucket.
- **A read that can't reach the bucket fails with `AgentVaultSessionLogStorageUnavailable`**: 400 when the
  settings or AWS side need fixing, 500 when S3 isn't responding. Never a 200 with no chunks, which callers read
  as "no logs". Only someone who can read the session log settings sees the cause.
- **Chunks are accepted for 24 hours after a session ends**, including when its owner is deleted (read from
  `updatedAt`, which the FK's `SET NULL` bumps). Deleting an identity must not erase its last minute.
- **History (`/logs`) is one LIST paged by size; the tail (`/logs/tail`) never LISTs.** Registering a chunk adds
  its name to a Redis stream per session (last 10, 2-minute TTL), not awaited, since the Redis client queues
  rather than fails while Redis is down. A tail with no cursor reads the stream from its start, so a chunk still
  uploading when the page opened arrives; the browser dedupes on `(chunkId, proxyId)` and refetches tail 404s
  while they may still be uploading. When a poll comes late or returns a full feed, the panel also merges in the
  newest history page, at most once a minute, since the feed may have dropped names it never saw. If that
  page doesn't reach the rows already shown, the panel says some requests may be missing and offers Reload.
- **The shared layer caps default storage on Infisical Cloud at 1 GiB per org per UTC day** (each upload counts as at
  least 16 KiB, 429 over it, allowed if Redis doesn't answer in 250 ms). External buckets and self-hosted instances
  aren't capped, since the bucket is the customer's. It's internal: no UI and no docs.
- **Default storage deletes by tag**: each upload is signed with `retention={n}d` from the plan
  (`agentVaultSessionLogRetentionDays`, 30 by default) and the operator's lifecycle rules delete. Unlike other plan
  limits, `null` here still means 30, so a plan never keeps logs forever by accident. Nothing ever deletes from
  external storage.
- **Default storage problems go to the server logs, never to an org.** The operator, not an org admin, owns that
  bucket: at boot, API pods list it, write a tagged test file, read it back and send a CORS preflight for `SITE_URL`,
  and log what failed; health skips default storage, and failed reads tell everyone, admins too, to contact support.
- **Each storage type has its own plan flag**: `agentVaultManagedStorage` and `agentVaultByoS3`. Cloud plans always include default storage unless the org's plan or an override turns it off (`withCloudPlanDefaults`), and self-hosted needs a license that includes it. The flag
  for the storage in use gates uploads and reads, so an org without it can't record or view session logs: unlike
  most paid features, which read from Infisical's database, each read is a billed S3 request. Keep the read check.
  Turning off is never gated, and turning off clears the saved storage, so it always frees the connection. The row
  stays, saying off: with no row, session logs are on in default storage. It's written even when nothing reads as
  saved, so a bucket the operator adds later doesn't turn logs back on. Health and the CORS probe only run while
  external storage is on and on the plan, since nothing else is recorded or shown.
- **Usage is counted on the way out, not from the cap counter.** Each upload link sends the aggregated PostHog event
  `Agent Vault Session Log Chunk Accepted` (`bytes`, `storageType`, and `records`, the proxy's own unchecked count,
  with its split into `brokered`, `passthrough`, `blocked` and `error` only when the split adds up to `records`;
  `getChunkDecisionProperties`), and
  the layer counts links on `infisical.object_storage.upload.*` for operators. The cap counter floors at 16 KiB, mixes
  storage types and stops at the cap, so it isn't a usage number.
- **Per-session request counts live in `agent_vault_session_stats`, never on the session row**: every chunk's upload
  link adds the proxy's own unchecked `recordCount` (and `brokered` when its split adds up) through `addChunkCounts`,
  and a write to `agent_vault_sessions` would move the `updatedAt` that retires an orphaned session. `brokered` goes
  null for good once a chunk comes without a split (CLIs before 0.45.5). A link asked for again counts its chunk again;
  fine for a display number, not for billing.
- **LLM usage rides the same upload link, into its own tables** (`agent_vault_session_llm_usage` per provider, model,
  speed, service tier, region and prompt band, `agent_vault_session_llm_unknown_usage` per reason). The proxy reads usage from Anthropic and OpenAI
  responses and sums it per chunk; `priceChunkLlmUsage` prices each call when it arrives, from the list prices in
  `agent-vault-llm-pricing.ts`, so a price change never rewrites a session's history and air-gapped installs estimate
  the same way. Rows keep every pricing input, so a wrong price can be fixed by recomputing the rows it priced; keep
  any new pricing input in the key for the same reason. Change prices by pull request, copied from the providers' pricing pages, never from memory. The
  estimate is list price only; every surface that shows it says so (`ESTIMATED_COST_NOTE` in the frontend).
- **Usage never costs a chunk.** `AgentVaultSessionLogLlmUsageSchema` drops usage that fails validation instead of
  refusing the upload, and takes providers, prompt bands and reasons this server doesn't know yet as plain bounded
  strings, which then read as unpriced. A request whose tokens the proxy couldn't read is never counted as zero: it is
  stored with its reason, and the UI says what each reason means and how to fix it.
- **A chunk's counts and LLM usage are added once, in one transaction.** `agentVaultSessionStatsDAL.claimChunk` takes
  the `AgentVaultSessionChunkCounts` lock and records `(sessionId, proxyId, chunkId)`; it returns false for a chunk
  already counted, because the proxy asks for a new upload link with the same chunk ID when the bucket refuses one.
  It keeps only a session's latest `AGENT_VAULT_SESSION_COUNTED_CHUNKS_KEPT` claims, so the table stays bounded.
  Write any new per-chunk total inside that transaction, after the claim.
- **A session keeps at most 100 usage rows and 16 reason rows** (`capSessionLlmUsageRows`, under that lock), since the
  proxy names them and a hostile one could grow them without bound. Past the cap, new rows fold into one `other` row
  that keeps their tokens, cost and counts. Counters stop at `AGENT_VAULT_LLM_USAGE_MAX_COUNTER` rather than overflow,
  since a stored counter past bigint would fail every later write for the session.
- **The settings body is `{ enabled: false }` or `{ enabled: true, storage }`.** Turning on always names the
  storage, so nothing guesses which one an `enabled: true` meant after an off cleared it.
- **External storage uses the generic `/app-connections/aws` routes with the project's `projectId`.**
  `createAppConnection` refuses any app but AWS in an Agent Vault project. The connection's AWS External ID is the
  project id (it was the org id), so a role that still trusts the org id fails until its trust policy changes.
- **The admin role carries the CASL `AppConnections` subject**, because the shared connection modals read CASL.

## The CLI

- **The proxy answers its own Infisical's session endpoints** for the session a request arrives on, through whichever
  door the agent already uses (CONNECT, plain HTTP, SOCKS5). On the host and port of its `--domain`, over http or https whatever `--domain`'s scheme, it forwards
  two paths to Infisical with the session's own token as the Bearer token, whatever the client sent:
  `<api>/v1/agent-vault/session/services` and `<api>/v1/agent-vault/session/skills`. Every other request to that host
  goes through like any request, so the session's token reaches nothing else in Infisical. For a well-formed token, the
  CONNECT to that host opens before the session check (`infisicalHostDefersGate`) and each request inside checks the
  session itself, so a refused session reads as JSON with its hint over TLS rather than a CONNECT failure curl can't
  show. SOCKS5 checks the session at login, before it knows the target, so it can't defer. At most 8 such requests run
  at once and the rest queue inside a 25s budget. Infisical's answer passes through unchanged; the proxy's own refusals
  (`busy`, `infisical_unreachable`, `method_not_allowed`, the session refusals) are JSON with a code and a hint, and
  their hints name the services URL. The proxy's port has no session endpoints, only `/_agent-vault/ca`.
- **The proxy names its Infisical only to a session it accepts**, in `X-Agent-Vault-Api-Url` on the CONNECT answer,
  its own refusals and the session endpoints' answers. A CONNECT to the deferred Infisical host checks the session
  first and logs a refusal like any other door: a refused one still gets its tunnel, marked
  `X-Agent-Vault-Decision: blocked` (or `error` when the session couldn't be checked) with the refusal's code in
  `X-Agent-Vault-Error` instead of the URL. `run` reads that as `agentvault.ProxyRefusalError`, not as a proxy too old
  to name its Infisical: it warns with the proxy's reason and starts the agent without skills, MCP servers or the
  variable rather than asking Infisical directly, since the proxy refuses everything the session sends. Only
  `session_invalid` on a session `run` just minted is asked again (1, 2 and 3 seconds), to outlast the proxy's
  5-second memory of a refusal from a replica that hadn't seen it. Every refusal the proxy writes carries
  `X-Agent-Vault-Error`. Refusals of the session itself (`session_invalid`, `session_unresolvable`,
  `proxy_revoked`) carry no URL, and the proxy deletes the header from every upstream answer. The published URL never
  carries `--domain`'s credentials, query or fragment. `agent-vault run` asks with a bare CONNECT once the session is minted (`agentvault.AskProxyAPIURL`, inside
  the same interrupt scope that revokes a minted session, with 20s for the proxy's own session lookup; no answer in
  time is not "too old").
  - The CONNECT answer crosses the network in the clear, so it is only a claim. `run` asks the session endpoints over
    TLS with the CA it just verified, at the claimed host, port and path even when `--domain` is http (the proxy
    answers them whatever the agent-side scheme), and uses the claim only if the answer from inside TLS names the same
    URL and, whatever its status, carries the endpoint's decision or a refusal the proxy wrote (`blocked`, `error`),
    never `passthrough` or `brokered`, which a host's own answer gets. A proxy refusal with no URL (a session refused
    since the CONNECT) neither confirms nor contradicts the claim. Otherwise the agent gets no variable, the skills come
    from Infisical directly, and `run` warns that something may be changing the proxy's answers. With `--no-skills`, a
    `HEAD` of the services list confirms the claim (logged with decision `discovery`).
  - Only a confirmed URL becomes `INFISICAL_AGENT_VAULT_URL`, minus its `/api`, since people hold and pass `--domain` the
    base URL (an inherited value never passes through). A proxy
    that names no Infisical is too old: the CLI asks Infisical directly, and if that fails too, the warning says the
    proxy is too old. Code that starts agents without `run` sets the variable itself, to the URL it passed the proxy in `--domain`.
  - Infisical's skills audit event records the proxy's IP, not the agent host's. The CLI reads the proxy's own `busy`,
    `infisical_unreachable`, `proxy_revoked` and `session_unresolvable` answers as the proxy's
    (`agentvault.IsInfisicalForwardRefusal`), and its
    `session_invalid` like Infisical's 401 (`agentvault.IsSessionRefusal`). The session endpoints pass Infisical's
    `Retry-After` on, which `run`'s retries honor.
- **Every forwarded or refused response carries `X-Agent-Vault-Decision`** (and `X-Agent-Vault-Service` when a
  service matched), set after the upstream's headers so an upstream can't forge them. The proxy's own errors are
  JSON with an `error` code and a `hint`; `message` keeps the text the proxy always sent.
- **The built-in `infisical-agent-vault` skill** comes with the other skills unless `--no-agent-vault-skill` (sent as
  `includeBuiltin=false`) or `--no-skills`. It decides whether it applies by running
  `curl -sS --noproxy "" "$INFISICAL_AGENT_VAULT_URL/api/v1/agent-vault/session/services"` on its own: a URL error from
  curl means the variable isn't set, so the agent isn't behind Agent Vault. `--noproxy ""` keeps the request on the
  proxy when the agent's `NO_PROXY` covers Infisical's host (`run` always adds `localhost` and `127.0.0.1`, and keeps
  the operator's own entries); without it the request reaches Infisical directly without the session's token. The
  skill reads only `session_invalid` as a dead session, and has the agent pass on any other error with its hint.
  Claude Code 2.1.72 blanks `$VAR` in any piped shell
  command, which made 4 of 40 runs in the first eval decide they weren't behind Agent Vault, so the skill says to run
  the command alone, with no pipe. Agents follow its wording closely: a gate line ending "Tell the user." made them ask
  before acting on unrelated tasks, and one pointing at `SSL_CERT_FILE` sent them to print their environment, proxy
  URL and session token included. Rerun the eval after any change to it.
- **`agent-vault run` gives Claude Code the session's MCP servers** when the agent's command is `claude`, unless
  `--no-mcp-servers`: Claude Code loads MCP servers only at start, so an agent can't use one it finds mid-session. `run`
  gets the services list through the confirmed tunnel (from Infisical directly behind an old proxy) and turns each
  ready `mcp` service into a server at its `url` (`type: sse` for the `sse` transport) with a placeholder in
  `credential.header`, so Claude Code never starts an OAuth sign-in; the proxy replaces it. It leaves out, with a warning, a server whose
  URL, header or name contains `$` (Claude Code fills in `${VAR}` from the agent's environment, the proxy URL with the
  session token included) and one whose host the agent's `NO_PROXY` covers (Claude Code would reach it without the
  credential; `httpproxy`'s matcher, which like Claude Code never proxies localhost), and says a server waiting for
  personal values needs them set up. Warnings and the line naming the servers show a name only through `quoted`/`listOf`.
  Its line naming the servers respects `--silent`, and a client that can't be built reports `INFISICAL_CUSTOM_HEADERS`
  without its value. The configuration goes in a 0600 temp file, removed when Claude Code exits, as
  `--mcp-config=<path>` right after `claude`: never the JSON on the command line, because on Windows npm's `claude.cmd`
  runs through cmd.exe, which reads `|`, `&`, `^` and `%NAME%` in an admin's URL or header name as part of a command.
  When `claude` is a `.cmd` or `.bat`, a temp path with any of those leaves the servers out with a warning. The `=` form
  matters: the flag is variadic, so a separate value would also take a prompt passed as the first argument, and Claude
  Code merges it with any `--mcp-config` the user passes. In the eval, S6 agents
  called `mcp__linear__list_issues` directly instead of curling JSON-RPC (3 turns instead of 6). Code that starts agents
  without `run` builds the same configuration from the list (docs: "Give the agent its MCP servers").
- **Session-endpoint requests go in the session log**, with the proxy's Infisical as the host and no service: the
  services list with decision `discovery` and the skills with `skills`. Each forwarded endpoint gets its own decision,
  so a new one on the allowlist needs a value and an outcome hover in `SessionLogRow.tsx`; the frontend shows and filters
  them all as Passthrough (`sessionLogOutcome`), so the outcome filter keeps four entries. The
  frontend offers Add Service only for blocked and passthrough rows, so never for these, and not for a blocked request to the session paths on Infisical's own host either (`isInfisicalSessionEndpointRequest`), such as a POST refused as the wrong method; an older frontend shows a raw
  value with its fallback badge.
- Trust is stateless: `agent-vault run` fetches the CA from the proxy on every run; `--ca-fingerprint` is an optional
  pin checked before anything is written. Re-enrolling a proxy replaces its CA, so pins, mounted copies,
  keychain entries and any agent already running through it break until updated or restarted.
- No sandbox, nothing stripped. The agent gets the parent's whole environment plus the proxy URL (session
  token inside) and the CA trust variables.
- `sessions create` mints a session and prints only the token, so `$(...)` captures it; `-o json|yaml` prints
  id, token, projectId, accessBundle, label and expiresAt. `--ttl` defaults to `never`; `--label` is optional.
  `sessions revoke <session-id>` revokes by id, and `sessions revoke --session-token <token>` calls
  `POST /session/revoke`, so an agent holding its token can end its own session. Neither prompts.
- `sessions create`, `run --access-bundle` and `skills push` need a project, resolved in this order:
  `--project-id`, `INFISICAL_AGENT_VAULT_PROJECT_ID`, `INFISICAL_PROJECT_ID`. With none the CLI stops with an error rather than leaning on the server fallback. It
  prints the project and its source on stderr, and `profile current` shows them too.
- The session flag is `--session-token`, not `--token`, so the root command's Infisical-token handling never
  reads it. The minting identity comes from `--client-id`/`--client-secret`, the access-token env vars, or the
  keyring login.
- The proxy exits after two consecutive heartbeat 401s: only Revoke Access, a deleted record or a changed
  signing secret produce one, and every session on it is dead at that point. Timeouts and 5xx ride the
  five-poll grace window and reset the counter.
- The enrollment dialog's Docker snippet mounts `/etc/infisical/agent-vault` (the root data dir). Without it a
  re-created container has no CA and a spent token.
- `--socks5-port` opens a second door: SOCKS5, always over TLS, with the session token as the password, for
  clients such as E2B that tunnel a sandbox's traffic from outside it. After login it takes the same path as
  `CONNECT`, so it handles HTTP/1.1 only; other TCP is closed, with a rate-limited warning in the proxy's log. On that door alone, under
  the any-host policy, a host no service names may not resolve to a private address (cloud metadata, the
  proxy's own network); `--socks5-allow-private-destinations` turns that off.

## The frontend

- The UI checks permissions (`permission.can`), never the role; the role badge only displays it. Where the server
  shapes a response by permission, the UI branches on the same action: a proxy's settings on proxy `edit`, a service's
  `variableReferences` on variables `read`, its OAuth sign-in state on bundle `edit`. Predicates used in more than one
  place live in `helpers/agentVaultPermissions.ts`.
- The service template catalog (`helpers/agentVaultTemplates.ts`) is frontend-only and never persisted; icons
  re-derive from the stored host pattern. The backend must never learn a service name.
- Docs links live in `pages/agent-vault/agent-vault-docs-urls.ts`; keep them pointing at existing pages.
- The browser fetches session logs straight from S3, so `frontend/index.html`'s CSP `connect-src` must list
  every host the SDK presigns: `*.s3.<region>`, the path-style `s3.<region>` used for dotted bucket names, and
  both `s3-fips` forms. A region added to `AWSRegion` needs its hosts there too.

## Follow-ups

- **Raw passthrough over SOCKS5.** Non-HTTP TCP to hosts no service names could be spliced through untouched,
  so SSH and databases work for SOCKS5 clients other than E2B. That traffic would carry no credential and
  produce no request logs.
- **OAuth Client Credentials grant (machine-to-machine, also called two-legged or app-only OAuth; RFC 6749 section 4.4).** OAuth variables support only the Authorization Code grant, where a person signs in. A Client Credentials variable would hold a token URL, client ID, secret and scopes, and Infisical would fetch a new token when the old one expires, under the same variable lock and swap. The token request and client authentication (`client_secret_basic`, `client_secret_post`) already exist in the dynamic secret OAuth2 provider (`ee/services/dynamic-secret/providers/oauth2.ts`).
