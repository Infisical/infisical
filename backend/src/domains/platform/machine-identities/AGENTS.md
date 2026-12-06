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
  applies its model's allow rules) and returns `TVerifiedLogin`; `identityLoginService.login` loads the identity and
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
- **Ports filled from outside**: `TFolderGrantPermissions` (Secrets' `secretsPermissionService`, handed in once
  through `machineIdentities.register` because Secrets is built later; `start()` refuses to run without it),
  `TIdentityLdapClient` (User Federation's LDAP client) and `TAuthTemplateLinks` (the EE auth-template module).

## Joined transactions

Narrow `within(tx)` types, DB only: no network, no KMS. See `../../AGENTS.md` ("Machine Identities joins legacy
transactions").

- `accessTokenService.within(tx)`: the identity-wide, org-membership and auth-method revocation markers, which must
  commit with the membership, identity or certificate write so a removed identity's token never works after commit,
  and `issuePersisted` for Token Auth and the instance-admin bootstrap. `issuePersisted` writes no uses counter, so a
  rolled-back token leaves nothing in Redis; the first use of a usage-limited token seeds its counter from the JWT,
  and that reseed is not atomic, so concurrent first uses can each pass (legacy seeded at issue and had this window
  only after Redis lost the counter).
  The caller calls `accessTokenService.bumpRevocationVersion` after its commit (a legacy transaction has no
  `afterCommit`).
- `identityService.within(tx)`: `createIdentity` and `attachTokenAuth`, for the super-admin bootstrap and the project
  service's template identities.
- EE `authTemplateLinks.within(tx).assertUnchangedForLink`: the template lock that keeps the template-then-auth-row
  order.

## Declared reads of other domains' tables

None yet. The identity listing store (search and lists joined with memberships, roles and projects) declares its
reads when it lands.
