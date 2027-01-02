# User Federation domain

How an org's members sign in through, and are provisioned by, an outside identity system: SAML, OIDC, LDAP, SCIM,
GitHub org sync, the external group to org role mappings, social login and the org's SSO settings. It sits above User
Accounts; lint bans importing it from any domain (see "Wiring" in `../../AGENTS.md`).

It holds the settings, the configuration, the sign-in, the GitHub team sync and most of the SCIM protocol: the
services and routers below. The SCIM writes listed under "Deferred legacy writers" are still in the legacy
`ee/services/scim`. The SSO configs' enums and audit fields are
`ee/models/sso-config-fields.ts`, which has no imports because a migration, the e2e tests and the gamma seed script
import it directly.

- **Services, each with its router in `{ce,ee}/router/`, mounted by `server/routes/v1/user-federation-routers.ts` with
  the legacy URLs, operationIds and audit events.** Routers record the audit log (Audit Log Core's recorder) and
  telemetry (`TTelemetryRecorder`); services never do.
  - ce: `OrgSsoSettingsService` (`/organization/sso-settings`; `within(tx).disableEnforcement` for the config
    services; `authorizeScimToggle` for the legacy org update; `recordGoogleSsoLogin`, see "Registers with User
    Accounts"), `ExternalGroupRoleMappingsService` (`/scim/group-org-role-mappings`), `SocialSignInService` (Google,
    GitHub and GitLab sign-in, `/sso` with `social-sign-in-router.ts`).
  - ee: `SamlService` (`/sso/saml/config`, deprecated `/sso/config`), `OidcService` (`/sso/oidc/config`),
    `LdapService` (`/sso/ldap/config` and deprecated `/ldap/config`, group maps with their groups from Access
    Control's `groupService.findGroupsByIds`, connection test), `ScimService`
    (`/scim/scim-tokens`, `/scim/scim-events`, `notifyExpiringTokens` for the daily resource notification cron,
    which pages its own tokens by id and takes org names from Organizations' `listOrgNames`, the admins from Access
    Control's `listUserRoleAssignmentsInOrgs` and their emails from User Accounts' `listUsersByIds`, leaving a token
    with no admin to mail unnotified,
    `checkToken` for the auth plugin's SCIM token mode, and `recordEvent` / `within(tx).recordEvent` for legacy SCIM),
    `GithubOrgSyncService` (`/github-org-sync-config`, `/sync-all-teams`, and `syncUserGroups` for the
    select-organization route, through `githubOrgSyncSignInHook`, which `server/routes/v3/index.ts` hands User
    Accounts' sign-in router).
  - ee SCIM protocol (`scim-router.ts`, `/scim/ServiceProviderConfig`, `/scim/Users`, `/scim/Groups`):
    `ScimUserService` (list, get, create) and `ScimGroupService` (list, get, create, replace, patch). A user create
    provisions only through `resolveAndAdmitExternalAccount` with an invited admission. Group replace and patch run under
    `ScimGroupLocks` first (create relies on the `(orgId, name)` unique index), then read the group and every member they add or remove inside that transaction, and
    change members through User Accounts' `userGroupMemberships.within(tx)` (never strict), the group through
    `groupManagementService.within(tx)` and invited members' mapped roles through `membershipService.within(tx)`.
    `scim_events` rows are written after the commit. A refusal the router answers in the SCIM error body carries
    `scimDetails()` (`ee/services/helpers/scim-errors.ts`); the router's scoped error handler turns it into
    `ScimRequestError`, and a refusal without it (plan restriction, validator message) keeps the house body.
  - ee sign-in, each beside its config service and sharing its prefix: `SamlSignInService` (`/sso/saml2/...`,
    `/sso/redirect/saml2/...`), `OidcSignInService` (`/sso/oidc/login`, `/callback`, `/login/error`,
    `/manage-group-memberships`), `LdapSignInService` (`/sso/ldap/login` and deprecated `/ldap/login`).
  - SAML, OIDC and LDAP create, update and delete configs through `SsoConfigLifecycle`
    (`ee/services/helpers/sso-config-lifecycle.ts`): permission, plan, org, the guards below, the write and the
    metric. Each service passes a `TSsoConfigProvider` (plan feature, messages, permissions, store, and the flags
    `findsOrgFirst` and `checksGoogleSsoBeforeConfigLookup` that keep each method's legacy order of refusals) and
    steps for its own validation, encryption and model change. Add a per-method check as a step, never a branch on the
    method in the lifecycle. Writes go through `SsoConfigWrites` (`ee/services/helpers/sso-config-writes.ts`),
    which turns enforcement and SCIM off through `orgSsoSettingsService.within(tx)` in the config write's transaction
    when the model's `reconfigure` says the active config's connection changed, and on deleting an active config. SAML and OIDC are guarded by Sso Edit already; LDAP's own permission is on the Ldap subject, so
    `LdapService.assertSsoEditAllowed` also asks for Sso Edit when the org enforces SSO.
  - The checks the config services share (org lookup with the Google SSO flag, a verified email domain, one active
    method) are `SsoConfigGuards`. The Google SSO flag and the active methods are read from the primary because they
    guard a write; the org row itself (only its existence and name) comes from Organizations' replica read.
  - GitHub team sync changes members only through User Accounts EE's `userGroupMemberships` (`addUsers` /
    `removeUsers`, or `applyUserGroupChanges` for several groups, non-strict), one transaction per change set, and creates groups through Access
    Control's `createGroup` (each in its own transaction). The reads the changes come from (the user's groups, the
    org's groups, members, verified GitHub links) read the primary. The changes that committed before a failure ride
    on the error (`githubOrgSyncChangesOf`), so the router and the sign-in hook audit them before answering.
  - Never call LDAP, an identity provider or GitHub inside a transaction: `LdapService.updateConfig` binds before it
    saves, the GitHub and OIDC checks run before any write, and the LDAP group search runs before the sign-in.
- **Sign-in services** take the IdP's assertion from their router (which owns passport, its keys, session prefixes,
  cookies and redirects) and provision only through User Accounts' federated account port, in this order:
  `findExternalAccount`, `resolveExternalAccount` and the org membership (both through
  `resolveAndAdmitExternalAccount`), group sync, `signInWithExternalAccount`. The asserted address and
  an existing user's stored one must be on a domain the org verified (`assertEmailDomainOwned`); the IdP is
  authoritative only when the org also enforces SSO. The org SSO setting `trustSsoEmails` (refused and ignored on
  Infisical Cloud, read through `OrgSsoSettings.trustsSsoEmails` and handed to SAML and OIDC as
  `TSsoSignInStart.trustsSsoEmails`) skips email verification like LDAP's instance trust, but never syncs the profile,
  and OIDC still sends a code when the IdP sends `email_verified: false`; LDAP ignores it. SMTP is checked only on a write that makes OIDC start sending verification codes
  (`OidcConfig.sendsVerificationCodes`): `OidcService` when a config turns active, `OrgSsoSettingsService` when trust
  turns off under an active OIDC config. A broken mailer never blocks editing, and SAML never checks it. Group sync
  skips a stale alias and runs in transactions
  `userGroupMemberships` opens (SAML and LDAP all changes in one `applyUserGroupChanges`, OIDC one `addUsers` or
  `removeUsers` per group), after any group is created. The pipeline every SSO sign-in shares is `SsoSignInFlow`
  (`ee/services/helpers/sso-sign-in.ts`): `begin` (login method, verified domain, account lookup, org) and `complete`
  (account domain, admission, the provider's `beforeSeatSync` / `afterSeatSync` steps, seat sync, session); each
  provider service keeps its config reads, group sync and session inputs. A failed sign-in's audits travel on the error (`withSignInAudits`); the router records
  them with `recordSignInAudits(deps, signInAuditsOf(error))`. Sign-up telemetry is the router's
  `TSsoSignUpTelemetry`, sent from the service's `newUser` after a sign-in succeeds; services never send it.
  `SocialSignInService` applies the login method and sign-up policies, the GitHub default org, and the `orgSlug` the
  Google flow carries (named in the session only for an org the user actively belongs to). A concurrent sign-in that
  created the same social alias for the same account is carried on with, not refused.
- **Org membership on provisioning** (`ce/services/helpers/account-admission.ts`, every SSO, social and SCIM create
  path): User Accounts writes the user and alias in its transaction, then Org Core's `orgUserMembershipService.addUserMember`
  adds the membership in its own, with the caller's status, inactive refusal, seat check and attributes. A stale alias
  skipped by `skipWritesWhenStale` gets no membership. A failed add rethrows with the resolution's audits on it
  (`withSignInAudits`), so the placeholder adoption audit is still recorded; the user and alias stay, and the next sign-in
  admits again. Social sign-in calls it inside
  its race fallback, so a concurrent sign-in it carries on with is not admitted twice.

- **Instance counts:** `userFederationInstanceCountService` gives instance-wide SSO config and SCIM token totals.
- **Owned tables:** `saml_configs`, `oidc_configs`, `ldap_configs`, `ldap_group_maps`, `scim_tokens`, `scim_events`,
  `github_org_sync_configs` (ee), `external_group_org_role_mappings` (ce). Stores write only the columns a change
  touches (`saveConfiguration`, `saveLastUsed`): a sign-in writes `lastUsed` while an admin edits the config, so never
  add a whole-row save. `saveConfiguration` clears `lastUsed` only when the model reset it (`isLastUsedReset`).
- **Declared exception, columns of `organizations`:** `authEnforced`, `scimEnabled`, `googleSsoAuthEnforced`,
  `googleSsoAuthLastUsed`, `bypassOrgAuthEnabled` and `ssoMfaTrust` are this domain's. In the domain only
  `OrgSsoSettingsStore` (ce) writes them, one change's columns per statement, because legacy org code still writes
  the rest of the row. Organizations owns the row and reads `authEnforced`, `googleSsoAuthEnforced` and
  `bypassOrgAuthEnabled` for its `SsoPolicy`; see its `AGENTS.md`.
- **Declared exception, cascade from `organizations`:** every owned table but `ldap_group_maps` (which cascades from
  `ldap_configs`) has a foreign key to `organizations` with `ON DELETE CASCADE`, so deleting an org deletes its configs,
  tokens, events and mappings without this domain running. That stays until this domain consumes
  `OrganizationModifiedEventV1` and deletes them itself; don't add cleanup for an org delete before then.
- **Declared exception, cross-domain reads:** only `ScimDirectoryStore` (ee), and only its reads that join org
  memberships to `users`. `listMembers`, `countMembers` and `findMember` (`organizations`, `memberships`, `users`,
  `user_aliases`) page memberships while filtering on `users` columns and return `totalResults`, so composing them
  through the owners would cost a read of every member per request. `listGroupMembersInOrg` and
  `listGroupOrgMemberships` (`memberships`, `users`, `groups`, `user_group_membership`) list a whole group with its
  members' names, so composing them would pass every member's id between two domains for each group on a page.
  Everything else SCIM reads comes from the owner's service: groups from Access Control's `groupManagementService`
  (`listOwnGroups`, `findOwnGroup`, `within(tx).findOwnGroup` / `findOwnGroupByName`), a group's users from
  `groupMemberService.within(tx).listUserIds`, memberships from `membershipService` (`getMember` and
  `getMembersByActors` on the primary after a write, `within(tx).findMembersByIds`) and names from User Accounts'
  `userService.listUsersByIds`. Every other store reads only the tables above; don't add to this list or to these
  methods.
- **Frozen keys, shared with legacy code during the migration:**
  - `ExternalGroupRoleMappingLocks` (`ce/data-access/external-group-role-mapping-locks.ts`):
    `PgSqlLock.ExternalGroupOrgRoleMappingUpdate`, which the previous release takes. Replace an org's mappings under
    it, with `current` read in the same transaction; `ExternalGroupRoleMappings.assertUnchangedSince` is the
    compare-and-swap.
  - `ScimGroupLocks` (`ee/data-access/scim-group-locks.ts`): `PgSqlLock.ScimGroupUpdate`, which the previous
    release takes around a SCIM group's member and name changes.
  - `SamlAssertionReplayCache` (`ee/data-access/saml-assertion-replay-cache.ts`): `KeyStorePrefixes.SamlAssertionReplay`
    with value `"1"`, claimed with NX for the assertion's own window (`SamlAssertion.assertReplayable`).
    The locks hash their keys exactly as `@app/keystore/keystore` does (`hashtext`, not the `hashtextextended` generic
    domain locks use), and a test pins each to its `PgSqlLock` definition; the cache calls `KeyStorePrefixes` itself.
    Never change one.
- **Rules live on the models, with the legacy messages:** `OrgSsoSettings` (enforcing SSO or Google SSO, SCIM),
  `SsoMethodSelection` (one active SSO method per org), `SamlConfig`, `OidcConfig` and `LdapConfig` (what a change
  resets, certificates, mTLS pairing), `LdapGroupMap` (case-insensitive CN matching), `ScimToken` (expiry),
  `SamlAssertion` (replay window). Plan checks and anything needing a decrypted value stay with the caller, which
  passes the verdict in (`secretsChanged`, `hasCertificate`).
- **Encrypted columns stay encrypted** in the models and stores. Callers decrypt with the org's data key through
  `orgCipher` (`ee/services/helpers/org-cipher.ts`), or `decryptLdapServer` for an LDAP config's bind and TLS fields,
  rather than building their own cipher pair.
- **Verifies subject tokens for the OAuth Server:** `oidcService` implements the OAuth Server's `TSubjectTokenVerifier`
  (`findSubjectTokenVerificationBlocker`, `verifySubjectToken`) and `domains.ts` passes it in, because the OIDC config
  is EE. Verification goes through `SubjectTokenClient` (`ee/clients/oidc/`), which fetches discovery documents and
  JWKS through the SSRF-safe fetcher. It refuses a token it will not accept with `AuthenticationRefusedError` and an
  org config or provider it cannot verify with at all with `ExternalSystemError`, whose message reaches the token
  endpoint's caller, so keep transport errors out of it.
- **Registers with User Accounts:** `domains.ts` passes `orgSsoSettingsService` as the `googleSsoLogins` of
  `userAccounts.register`, so User Accounts can stamp `googleSsoAuthLastUsed` on a Google sign-in without importing
  this domain.
- **Answers each org's SSO method:** `ssoMethodService.findOrgAuthMethods` (on the CE port `TSsoMethodDirectory`)
  gives each org's active method, `saml`, then `oidc`, then `ldap`, from each config store's `listActiveOrgIds`. Org
  rows don't carry it: Federation's SSO redirect and SCIM read it here, `domains.ts` passes it to Org Management as
  `TOrgSsoMethods`, and the legacy `scim-user-change-service.ts` takes it from `server/routes/index.ts`.
- **Read by Org Management:** `domains.ts` passes `oidcService` to Org Management as `TOidcEmailPolicy` (an invitation
  to an org enforcing SSO refuses addresses its OIDC config would) and as `TOidcGroupSync` (the group member routes
  refuse changes an OIDC config manages). Org Management's role delete asks
  `externalGroupRoleMappingsService.isRoleMapped` instead of reading the mappings.
- **Deferred legacy writers, until provisioning moves:** `ee/services/scim/scim-user-change-service.ts` (SCIM user
  update and replace, which record their `scim_events` row through `scimService.within(sealKnexTransaction(trx))`;
  user delete through `deleteOrgMembershipsFn`; group delete with its synchronous teardown), served by the legacy
  `ee/routes/v1/scim-router.ts` at the same `/scim` prefix, and, for the `organizations` columns, `org-service`
  (`updateOrg` writes `scimEnabled` after `authorizeScimToggle`).
- **Database node:** the services read the replica for a plain get or list, as legacy did, and the primary for a read an
  update or delete writes from, the guards, the SCIM events list and the SCIM expiry listing (marked tokens must leave
  the next page). Stores read the replica unless the caller passes `readFrom: ReadFrom.Primary` or runs them in a
  transaction; `ScimEventStore.listSince` and `ExternalGroupRoleMappingStore.findByOrgId` take their read options as a
  required argument so the primary reads can't be dropped by accident. `ExternalGroupRoleMappingStore.replace` writes
  several statements: run it in a transaction under the mapping lock, after comparing the primary read with
  `assertUnchangedSince`.
- **Duplicates:** the SAML, OIDC and LDAP config stores refuse a second config with `StateConflictError` (the legacy
  409), `GithubOrgSyncConfigStore.insert` with `RuleViolationError` (the legacy 400), and `LdapGroupMapStore.insert`
  returns null, which `LdapService.createGroupMap` turns into a `StateConflictError` naming the group (the legacy 409).
- Tests: each store has a contract suite in `testing/` run in memory (`*.test.ts`) and on Postgres
  (`*.integration-test.ts`). Service tests build everything over in-memory stores and fakes with
  `buildUserFederation` (ce) and `buildUserFederationEe` (ee), which set the org up with SSO settings, a verified
  email domain and admin permissions.
- **Clients (`ee/clients/`), built by `UserFederationEeModule` for its services; `ldapClient` is also handed to the
  legacy machine-identity LDAP login from `server/routes/index.ts`.** Each takes only what it reads from the env config (`isCloud`,
  `isDevelopmentMode`, `ALLOW_INTERNAL_IP_CONNECTIONS`), read per call, because `@app/lib/validator` reads the same
  values itself.
  - `LdapClient` and `OidcClient` have `assertUrlAllowed`, the save-time check of a URL an admin enters, refused with a
    `RuleViolationError` carrying the validator's message.
  - `LdapClient` (`testConnection`, `searchGroups`, `isValidFilter`, `buildTlsOptions`, `pinTarget`). Every connection goes to an
    address `pinTarget` checked, since ldapjs resolves the host again when it connects. User search and bind is not
    here: `passport-ldapauth` does it from the options `pinTarget` returns (`LdapAuth` in the integration test shows
    the shape). The machine-identity LDAP login (`machine-identities/ce/services/ldap-auth`) gets the same client as a register
    argument of `registerIdentityLdapAuthRouter`, and `isValidLdapFilter` through `domains.ts`; its raw `{ ca }` TLS
    options go to `pinTarget` without `buildTlsOptions`, so no new certificate error appears on that path.
  - `OidcClient` (`discoverIssuer`, `secureIssuer`, `createClient`): every request openid-client makes is checked
    when it connects, not only when the config is saved. Keep the two agents without keep-alive.
  - `GithubClient` (`assertOrganizationReadable`, `assertStoredTokenUsable`, `listTeams`,
    `listUserTeams`): owns GitHub's cursors and the messages for a refused token, so callers never match on a status.
  - Errors: only what the legacy code built as a `BadRequestError` is a `RuleViolationError` (same 400, same message).
    A refusal `@app/lib/validator` raises is passed through unchanged (it is the HTTP layer's 400 and a domain cannot
    name it, so `isRefusedRequest` in `ee/clients/ldap/errors.ts` recognises it), and a raw ldapjs or octokit error
    is not wrapped, because wrapping would change the 500 body.
  - The audit sanitizers the config routers use (`sanitizeLdapConfigAuditFields`,
    `sanitizeOidcConfigAuditUrls`) live in `ee/services/helpers/`, because a router may not import a client.
  - Tests: the LDAP client runs against a real OpenLDAP (`setupLdap`, `client.integration-test.ts`); the address
    checks run against sockets in `client.ssrf.test.ts`; GitHub against a fake Octokit factory.
