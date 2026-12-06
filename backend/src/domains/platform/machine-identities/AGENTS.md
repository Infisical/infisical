# Machine Identities domain

Machine identities, their 13 auth methods, and the access tokens they log in for. The legacy code
(`src/services/identity*`, `membership-identity`, the `identity-*-auth` folders, `ee/services/identity-auth-template`)
moves here in phases; until a piece has moved, the legacy copy is the live one and this domain only holds its types.
`THROW-SITES.md` maps every legacy throw to its domain error kind; it goes away when the legacy code does.

- **Owns** `identities`, `identity_access_tokens`, `identity_access_token_revocations`, `identity_ua_client_secrets`,
  the 13 method tables (`identity_{token,universal,kubernetes,gcp,azure,alicloud,aws,oci,oidc,jwt,ldap,tls_cert,spiffe}_auth(s)`)
  and, in `ee/`, `identity_auth_templates`. Memberships, roles and privileges (and the membership's `lastLoginTime` /
  `lastLoginAuthMethod`) are Access Control's: write the last login through `membershipService.recordIdentityLogin`.
- **Read where the legacy code read**, or a revoked token can slip through on a lagging replica:
  `revocationStore.findActiveForToken` and `identityStore.findTrustedIpsByAuthMethod` always read the primary,
  `accessTokenStore.findById` (a legacy token without full claims) reads the replica by default. The revocation
  version, lockout state and trusted-IP cache entries are read from the primary Redis.
- **Redis keys, TTLs and value shapes are frozen** and live as file-local constants in each `ce/data-access/*-cache.ts`;
  each cache's test asserts them against `KeyStorePrefixes` / `KeyStoreTtls` in `@app/keystore/keystore`, which pods
  of the previous release still use. `IdentityLoginRootOrg` and `IdentityLoginRateLimit` stay with the rate-limit
  plugin.
- **Login refusals** are `AuthenticationRefusedError` with `details: TIdentityAuthRefusal` (`reasonCode`, `identityId`,
  `orgId`, `identityName`); the login routers read `details` for the `LOGIN_*_FAILED` audit log before the error is
  mapped. A refused lockout lock is `RateLimitedError` "Failed to acquire lock: rate limit exceeded" (429).
- **Config comes through `TMachineIdentitiesConfig`** (`AUTH_SECRET`, `MAX_MACHINE_IDENTITY_TOKEN_AGE`,
  `LEGACY_IDENTITY_ACCESS_TOKEN_EXPIRATION_ENFORCED_AT`), never `getConfig()`.

## Frozen decisions

- **Verification and issuance are split.** A method's service only verifies (finds its config, calls its client,
  applies its model's allow rules) and returns `TVerifiedLogin`. The method loads its config row before calling
  `login`, since the `AccessTokenPolicy` it passes comes from that row. `identityLoginService.login` loads the identity and
  org, runs `verify` inside the metered block, resolves the sub-org, records the last login (debounced by
  `LastLoginDebounceCache`) and issues. Universal Auth and LDAP wrap their own `verify` with `LockoutPolicy` and
  `lockoutCache.withLock` (UA: 300 ms, 3 retries; LDAP: 500 ms, 10 retries; both 300 ms delay, 100 ms jitter). Token
  Auth has no login and issues through `accessTokenService` directly.
- **`authMethodAdminService` is every method's config skeleton**: `assertCanManage` (identity in the actor's org,
  project scope, `assertIdentityAuthAccessAllowed`, the instance-admin guard), `validatePolicy`, `runChange` (the
  method's write and the `identity.authentication.auth-method-changed` event in one transaction) and `afterRevoke`
  (revocation marker plus version bump, then the trusted-IP cache).
- **The TTL check on update is not uniform and stays that way**: a TTL left out falls back to the existing max TTL for
  UA, Token, AWS, Azure, GCP, JWT, Kubernetes and OIDC, and to the existing TTL for AliCloud, LDAP, OCI, SPIFFE and TLS
  (`MissingTtlFallback`). Both use the legacy `||` reading, so a sent 0 counts as not sent in the check.
- **`AccessTokenPolicy.restrictsIps` keeps the legacy comparison** against the strings `0.0.0.0/0` and `::/0`. A parsed
  wildcard is stored as `0.0.0.0` with prefix 0, so it counts as restricting and sets the token's
  `ipRestrictionEnabled` claim; the IP check still lets every address through.
- **The event name is pre-ADR.** `identity.authentication.auth-method-changed` and the `identity.authentication`
  resource type cannot take the `EventDefinition` form, so `buildIdentityAuthMethodChangedEvent` builds a raw
  `TEventInput`.
- **Signatures in `ce/services/dependencies.ts` are frozen** for `TIdentityLoginService`, `TAuthMethodAdminService`,
  `TAccessTokenService` and `TIdentityService`; the `Fake*` services in `ce/testing/` implement them, state-based.
  `TIdentityService` holds only what code outside its folder calls; the router-facing CRUD is added to it, additions
  only.
- **Ports filled from outside**: `TFolderGrantPermissions` (Secrets' `secretsPermissionService`) and
  `TProjectMemberPolicy` (Project Management's product role rules and the admin a project must keep), both handed in
  once through `machineIdentities.register` because those domains are built later or may not be imported here;
  `start()` refuses to run without them. Also `TIdentityLdapClient` (User Federation's LDAP client) and
  `TAuthTemplateLinks` (the EE auth-template module).
- **Identity CRUD is two services over one write path.** `IdentityService` (`ce/services/identities/`) serves the v1
  `/identities` and v2 `/organization/identities` APIs; `ProjectIdentityService` (`ce/services/project-identities/`)
  serves identities a project owns. Both create, update and delete through `IdentityLifecycle`, so the two scopes keep
  the same transaction. The v1 and v2 differences are the API's and stay: v1 treats `hasDeleteProtection: false` and an
  empty name as "no change" and refuses with "Identity has delete protection"; v2 compares against `undefined` and
  refuses with "Cannot delete identity while delete protection is enabled". Only an instance admin (a super-admin user
  or an instance-admin identity, read from `actor.principal`) may modify an instance-admin identity.
- **The legacy v1 delete stays legacy for a parent org's identity.** `DELETE /api/v1/identities/:id` runs in
  `services/identity/identity-service.ts`: an identity the actor's org owns goes to `deleteOwnedOrgIdentity`; one
  inherited from a parent org is only removed from the sub-org through `membershipIdentityService.removeIdentityFromOrg`.

## Joined transactions

Narrow `within(tx)` types, DB only: no network, no KMS. See `../../AGENTS.md` ("Machine Identities joins legacy
transactions").

- `accessTokenService.within(tx)`: the identity-wide, org-membership and auth-method revocation markers, which must
  commit with the membership, identity or certificate write so a removed identity's token never works after commit,
  and `issuePersisted` for Token Auth and the instance-admin bootstrap. `issuePersisted` writes no uses counter, so a
  rolled-back token leaves nothing in Redis; the first use of a usage-limited token seeds its counter from the JWT
  with SET NX and then decrements it, so concurrent first uses each take one use.
  The caller calls `accessTokenService.bumpRevocationVersion` after its commit (a legacy transaction has no
  `afterCommit`).
- `identityService.within(tx)`: `createIdentity` (the project service's template identities) and `attachTokenAuth`
  (the super-admin bootstrap; it throws until Token Auth lands in this domain).

The identity writes bring other domains into this domain's transaction (see `../../AGENTS.md`), all in
`IdentityLifecycle`: Access Control's `membershipService.within(tx)` for the org and project memberships, role
changes and metadata (`replaceAttributes`), and, for a project identity delete, `removeMembers` with the admin the
product must keep; Alerting's `alertLifecycleService.within(tx).deleteAlertsForDeletedResource` on delete; and, for the
v1 create's seat limit, `organizationsService.within(tx).lockAndCountBillableOrgActors`. The delete writes the
identity-wide revocation marker in the same transaction (`accessTokenService.within(tx).insertIdentityRevocation`)
and bumps the revocation version after it commits.
- EE `authTemplateLinks.within(tx).assertUnchangedForLink`: the template lock that keeps the template-then-auth-row
  order.

## Declared reads of other domains' tables

`IdentityListingStore` (`ce/data-access/identity-listing-store.ts`) is read-only and builds the API's list, search and
detail responses, ported query for query from the legacy DALs. It joins:

- Access Control: `memberships`, `membership_roles`, `roles` (custom role name and slug), `identity_metadata`,
  `identity_group_memberships` and `user_group_memberships` (projects an actor reaches through a group).
- Projects: `projects` (name, slug, type; projects with `deleteAfter` set are left out).
- Organizations: `organizations` (the root org an identity belongs to).

Writes to those tables go through their owners' services, never through this store. `memberships.scopeProjectId` is
text, not uuid: bind project id lists with `inList(..., "text")`.
