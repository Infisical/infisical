# User Federation domain

How an org's members sign in through, and are provisioned by, an outside identity system: SAML, OIDC, LDAP, SCIM,
GitHub org sync, the external group to org role mappings, social login and the org's SSO settings. It sits above User
Accounts; lint bans importing it from any domain (see "Wiring" in `../../AGENTS.md`).

So far it holds the models, stores and clients. The legacy services in `ee/services/{saml-config,oidc,ldap-config,scim,
github-org-sync,sso-config}` and `services/external-group-org-role-mapping` still serve every request and write every
table below; they move here phase by phase, each with its callers.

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
- **Declared exception, cross-domain reads:** `ScimTokenStore.listExpiring` joins `organizations`, `memberships`,
  `membership_roles` and `users` for the org's name and accepted admins' emails; `LdapGroupMapStore.listWithGroupsByConfigId`
  joins `groups` for each map's group name and slug. Each moves behind the owner's service once it exists.
- **Frozen keys, shared with legacy code during the migration:**
  - `ExternalGroupRoleMappingLocks` (`ce/data-access/external-group-role-mapping-locks.ts`):
    `PgSqlLock.ExternalGroupOrgRoleMappingUpdate`, which the legacy mapping DAL takes. Replace an org's mappings under
    it, with `current` read in the same transaction; `ExternalGroupRoleMappings.assertUnchangedSince` is the
    compare-and-swap.
  - `ScimGroupLocks` (`ee/data-access/scim-group-locks.ts`): `PgSqlLock.ScimGroupUpdate`, which legacy SCIM takes
    around a group's member and name changes.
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
- **Encrypted columns stay encrypted** in the models and stores. Callers decrypt with the org's data key.
- **Registers with User Accounts:** `domains.ts` passes `oidcService` as the `ssoDirectory` of
  `userAccounts.register`, so User Accounts can tell whether an org's OIDC config manages group memberships without
  importing this domain.
- **Declared readers elsewhere:** Organizations' `ExternalGroupRoleMappingStore` reads the mappings (to refuse
  deleting a mapped role), and its org reads take `saml_configs`/`oidc_configs` for `orgAuthMethod`.
- **Deferred legacy writers:** `saml-config-service`, `oidc-config-service`, `ldap-config-service` (configs and group
  maps), `scim-service` (tokens, events, the group rename on mappings), `github-org-sync-service`,
  `external-group-org-role-mapping-service` (through `updateExternalGroupOrgRoleMappingForOrg`), and, for the
  `organizations` columns, `org-service` (`updateOrg` for `scimEnabled`, `updateOrgSsoSettings`), the SSO config
  services (turning enforcement off) and `auth-login-service` (`googleSsoAuthLastUsed`).
- **Database node, for when callers move:** legacy reads these tables from the replica (ormify `find`, `findOne`,
  `findById`), except `scimEventsDAL.findEventsByOrgId` and the mapping pre-read (primary), and the LDAP group maps read
  during LDAP login (in the login's transaction). Stores read the replica unless the caller passes
  `readFrom: ReadFrom.Primary` or runs them in a transaction; `ScimEventStore.listSince` and
  `ExternalGroupRoleMappingStore.findByOrgId` take their read options as a required argument so the primary reads
  can't be dropped by accident. `ExternalGroupRoleMappingStore.replace` writes several statements: run it in a
  transaction under the mapping lock, after comparing the primary read with `assertUnchangedSince`.
- **Duplicates:** the SAML, OIDC and LDAP config stores refuse a second config with `StateConflictError` (the legacy
  409), `GithubOrgSyncConfigStore.insert` with `RuleViolationError` (the legacy 400), and `LdapGroupMapStore.insert`
  returns null so its caller can name the group in the legacy `ConflictError` message.
- Tests: each store has a contract suite in `testing/` run in memory (`*.test.ts`) and on Postgres
  (`*.integration-test.ts`).
- **Clients (`ee/clients/`), built by `UserFederationEeModule` and handed to the legacy SSO services from
  `server/routes/index.ts` until their callers move here.** Each takes only what it reads from the env config (`isCloud`,
  `isDevelopmentMode`, `ALLOW_INTERNAL_IP_CONNECTIONS`), read per call, because `@app/lib/validator` reads the same
  values itself.
  - `LdapClient` (`testConnection`, `searchGroups`, `buildTlsOptions`, `pinTarget`). Every connection goes to an
    address `pinTarget` checked, since ldapjs resolves the host again when it connects. User search and bind is not
    here: `passport-ldapauth` does it from the options `pinTarget` returns (`LdapAuth` in the integration test shows
    the shape). The machine-identity LDAP login (`services/identity-ldap-auth`) uses the same client through
    `server.services.ldapClient`, and `isValidLdapFilter` through `domains.ts`; its raw `{ ca }` TLS options go to
    `pinTarget` without `buildTlsOptions`, so no new certificate error appears on that path.
  - `OidcClient` (`discoverIssuer`, `secureIssuer`, `createClient`): every request openid-client makes is checked
    when it connects, not only when the config is saved. Keep the two agents without keep-alive.
  - `GithubClient` (`assertOrganizationReadable`, `assertStoredTokenUsable`, `validateToken`, `listTeams`,
    `listUserTeams`): owns GitHub's cursors and the messages for a refused token, so callers never match on a status.
  - Errors: only what the legacy code built as a `BadRequestError` is a `RuleViolationError` (same 400, same message).
    A refusal `@app/lib/validator` raises is passed through unchanged (it is the HTTP layer's 400 and a domain cannot
    name it, so `isRefusedRequest` in `ee/clients/ldap/errors.ts` recognises it), and a raw ldapjs or octokit error
    is not wrapped, because wrapping would change the 500 body.
  - The pure helpers legacy routers need (`isValidLdapFilter`, `sanitizeLdapConfigAuditFields`,
    `sanitizeOidcConfigAuditUrls`) are re-exported from `domains.ts`.
  - Tests: the LDAP client runs against a real OpenLDAP (`setupLdap`, `client.integration-test.ts`); the address
    checks run against sockets in `client.ssrf.test.ts`; GitHub against a fake Octokit factory.
