# Machine Identities domain

Machine identities, their 13 auth methods, the access tokens they log in for and, in `ee/`, auth templates. Identity
memberships are served by Org Management and Project Management. The one legacy piece left is
`services/membership-identity/membership-identity-service.ts`: removing an identity from an org or project, and the v1
identity delete, because their transaction also runs legacy project access revocation and PKI application cleanup.

- **Owns** `identities`, `identity_access_tokens`, `identity_access_token_revocations`, `identity_ua_client_secrets`,
  the 13 method tables (`identity_{token,universal,kubernetes,gcp,azure,alicloud,aws,oci,oidc,jwt,ldap,tls_cert,spiffe}_auth(s)`)
  and, in `ee/`, `identity_auth_templates`. Memberships, roles and privileges (and the membership's `lastLoginTime` /
  `lastLoginAuthMethod`) are Access Control's: write the last login through `membershipService.recordIdentityLogin`.
- **Read where the legacy code read**, or a revoked token can slip through on a lagging replica:
  `revocationStore.findActiveForToken` and each method store's `findTrustedIps` always read the primary,
  `accessTokenStore.findById` (a legacy token without full claims) reads the replica by default. The revocation
  version, lockout state and trusted-IP cache entries are read from the primary Redis.
- **Redis keys, TTLs and value shapes are frozen** and live as file-local constants in each `ce/data-access/*-cache.ts`;
  each cache's test asserts them against `KeyStorePrefixes` / `KeyStoreTtls` in `@app/keystore/keystore`, which pods
  of the previous release still use. `IdentityLoginRootOrg` and `IdentityLoginRateLimit` stay with the rate-limit
  plugin.
- **Login refusals** are `AuthenticationRefusedError` with `details: TIdentityAuthRefusal` (`reasonCode`, `identityId`,
  `orgId`, `identityName`), built by `identity.loginRefusal` once the identity is known; the login routers read `details` for the `LOGIN_*_FAILED` audit log before the error is
  mapped. A refused lockout lock is `RateLimitedError` "Failed to acquire lock: rate limit exceeded" (429).
- **Config comes through `TMachineIdentitiesConfig`** (`AUTH_SECRET`, `MAX_MACHINE_IDENTITY_TOKEN_AGE`,
  `LEGACY_IDENTITY_ACCESS_TOKEN_EXPIRATION_ENFORCED_AT`, `OTEL_TELEMETRY_COLLECTION_ENABLED`, `SALT_ROUNDS`,
  `SITE_URL`, and the TLS client certificate header keys `IDENTITY_TLS_CERT_AUTH_CLIENT_CERTIFICATE_HEADER_KEY` and
  `IDENTITY_TLS_CERT_AUTH_CLIENT_CERTIFICATE_CHAIN_HEADER_KEY`, which callers outside the domain read from
  `clientCertificateHeaderKeys`), never `getConfig()`.
- **The identity credential alert** (`ce/services/alert-provider/provider.ts`, expiring UA client secrets and Token
  Auth tokens, and auth method changes) is `MachineIdentitiesModule.alertProvider`, registered in `createDomains`. Its
  scans read through `CredentialAlertStore`; users, projects and memberships come from their owners' services.
- **The Kubernetes Auth gateway usage provider** (`ce/services/gateway-usage-provider/provider.ts`,
  `GatewayUsageKind.KubernetesAuths`) is `MachineIdentitiesModule.gatewayUsageProvider`, registered in `createDomains`
  with `gatewayEe.registerUsageProvider`, so Gateway's delete guard and "connected resources" views see the configs
  that send through a gateway or pool. Never add it back to `buildGatewayUsageProviders`, or the kind registers twice.

## Frozen decisions

- **Verification and issuance are split.** A method's service only verifies (finds its config, calls its client,
  applies its model's allow rules) and returns `TVerifiedLogin`. The method loads its config row before calling
  `login`, since the `AccessTokenPolicy` it passes comes from that row. `identityLoginService.login` loads the identity and
  org, runs `verify` inside the metered block, resolves the sub-org, records the last login (debounced by
  `LastLoginDebounceCache`) and issues. Universal Auth and LDAP wrap their own `verify` with `LockoutPolicy` and
  `lockoutCache.withLock` (UA: 300 ms, 3 retries; LDAP: 500 ms, 10 retries; both 300 ms delay, 100 ms jitter). Token
  Auth has no login and issues through `accessTokenService` directly.
- **`authMethodAdminService` is every method's config skeleton**: `assertCanManage` (identity in the actor's org,
  project scope, `assertIdentityAuthAccessAllowed`, the instance-admin guard), `validatePolicy` and `runChange` (the
  method's write and the `identity.authentication.auth-method-changed` event in one transaction; on removal also the
  token rows and the revocation marker, then the version bump and trusted-IP cache after commit).
- **A max TTL of 0 means no limit** everywhere: in the attach schemas (`isTtlWithinMaxTtl`), on create and in
  `AccessTokenPolicy.update`. An update checks the pair only when it sends a TTL or max TTL, and a value it leaves out
  is the stored one. Login responses report the issued token's TTL as `expiresIn`, never the method's.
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
  `start()` refuses to run without them. `TAuthTemplateLinks` is the other outside port: `createDomains` builds
  `MachineIdentitiesEeModule` after Secrets and hands its `authTemplateService` in once through
  `machineIdentities.registerAuthTemplateResolver`; until that runs every `templateId` is refused with the auth
  template plan message. `TIdentityLdapClient` and
  `kmsDataKeyService` are plain constructor dependencies (`userFederationEe.ldapClient`, `kmsCore.kmsDataKeyService`),
  built before this domain.
- **Identity CRUD is two services over one write path.** `IdentityService` (`ce/services/identities/`) serves the v1
  `/identities` and v2 `/organization/identities` APIs; `ProjectIdentityService` (`ce/services/project-identities/`)
  serves identities a project owns. Both create, update and delete through `IdentityLifecycle`, so the two scopes keep
  the same transaction. The v1 and v2 differences are the API's and stay: v1 treats `hasDeleteProtection: false` and an
  empty name as "no change" and refuses with "Identity has delete protection"; v2 compares against `undefined` and
  refuses with "Cannot delete identity while delete protection is enabled". Only an instance admin (a super-admin user
  or an instance-admin identity, read from `actor.principal`) may modify an instance-admin identity.
- **An edit saves over the version it read.** A row's version is Postgres's `xmin` (`ce/data-access/row-version.ts`),
  which every UPDATE to the row changes. `IdentityStore.update`, `AccessTokenStore.update` and `AuthMethodStore.update`
  write only where `xmin` still matches the model's `version`, else throw `staleSaveError` (a 409), so a save never puts
  back a value another request wrote after this one read the row. Select `WITH_VERSION` in every read a model is built
  from, or its saves fail; a model from `create` has no version until it is read back. Read the row an edit saves from
  the primary, and save the model a save returned, never the one you passed. Any other UPDATE of these rows also
  refuses an edit in flight: intended for template writes and `AccessTokenStore.revoke` (never version-checked, so a
  revocation cannot fail), and accepted for SPIFFE's `updateCachedBundle`, where an edit racing a login's bundle
  refresh gets a retryable 409. Think twice before adding a bookkeeping write to one of these rows.
- **The legacy v1 delete stays legacy for a parent org's identity.** `DELETE /api/v1/identities/:id` runs in
  `membershipIdentityService.deleteIdentity`: an identity the actor's org owns goes to `deleteOwnedOrgIdentity`; one
  inherited from a parent org is only removed from the sub-org, in the same transaction as a membership removal.

## Adding an auth method

Copy AWS Auth (a plain verifier) or Universal Auth (credentials and a lockout). Per method:

- `ce/models/<method>.ts`: the config model over `AccessTokenPolicy`, with its allow rules (`assert*`). A method with
  an external system gets a client in `ce/clients/<method>/` behind a port, and a `Fake*` in `ce/testing/`.
- `ce/services/<method>/dependencies.ts`: the method's store, client and service types, re-exported from
  `ce/services/dependencies.ts` with `export type * from`; stores and clients import them through
  `../services/dependencies`, never the method folder (lint enforces it).
- `ce/data-access/<method>-store.ts`: `extends AuthMethodStore` with the table, name and `restore`; it also answers
  the method's trusted IPs (`findTrustedIps`, primary).
- `ce/services/<method>/service.ts` holds only what is the method's own. Login builds its `AccessTokenPolicy` from the
  config row and calls `identityLoginService.login` with a `verify` that throws `identity.loginRefusal({ message,
  reasonCode })`, whose details the failure metric and audit read. Config writes go `assertCanManage` (or `assertCanAccess` for reads), then
  `validatePolicy` (and `parseTrustedIps` for any other IP list), then `runChange(change, ({ stores }) => write)`, which
  on removal also deletes the method's token rows and writes its revocation marker in the same transaction, so the
  marker never commits without the removal or goes missing after it. Never check permissions, plans
  or the instance-admin guard in the method service, except a plan only that method needs (LDAP's `PlanFeature.Ldap`)
  and Kubernetes Auth's gateway checks: those keep identity-specific plan messages and skip the attach permission for
  a gateway a linked template supplies, so `gatewayAttachService.assertKubernetesProxyAttachable` does not fit them.
- `ce/router/<method>-router.ts`: same URLs, schemas, rate limits and audit events as the legacy router, with its
  services from `TMachineIdentitiesRouterDeps`. Login records the audit and failure audit through
  `identityLoginAudit` (`router/helpers/identity-login-audit.ts`) on a system context with the identity as actor (a
  failed audit is logged, never fails the login) and telemetry through `loginTelemetry.recordLogin`. Keep the legacy
  `server.identityLoginRateLimit` preHandler only where the legacy route had one (UA and LDAP have none). Build the
  login 200 body from `accessTokenResponseSchema()` and check the TTL pair with `isTtlWithinMaxTtl` (attach) and
  `isOptionalTtlWithinMaxTtl` (update) from `router/helpers/`, and give the attach and update audits one file-local
  `configMetadata(config)`, so the frozen schemas and messages have one copy.
- Wiring, one line each: `buildStores` (`ce/data-access/build-stores.ts`), `TMachineIdentitiesStores`,
  `trustedIpsReaders` and the service in `module.ts`, the in-memory store in
  `ce/testing/build-machine-identities-stores.ts`, the service in `TMachineIdentitiesRouterDeps` and
  `server/routes/machine-identities-router-deps.ts`, the router export in `module.ts` and its registration in
  `server/routes/v1/index.ts`. Then delete the legacy service, DAL, router, `server.services` entry and fastify type.

## Joined transactions

Narrow `within(tx)` types, DB only: no network, no KMS. See `../../AGENTS.md` ("Machine Identities joins legacy
transactions").

- `accessTokenService.within(tx)`: the identity-wide, org-membership, auth-method and disabled-identity revocation
  markers, which must commit with the membership, identity or certificate write so a removed or disabled identity's
  token never works after commit,
  and `issuePersisted` for Token Auth and the instance-admin bootstrap. `issuePersisted` writes no uses counter, so a
  rolled-back token leaves nothing in Redis; the first use of a usage-limited token seeds its counter from the JWT
  with SET NX and then decrements it, so concurrent first uses each take one use.
  The caller calls `accessTokenService.bumpRevocationVersion` after its commit (a legacy transaction has no
  `afterCommit`).
- `identityService.within(tx)`: `createProjectIdentity` (template identities, from project creation and template
  apply), which writes the identity and its org and project memberships through `IdentityLifecycle.create`;
  `createIdentity`, the identity row alone, and `attachTokenAuth` (the super-admin bootstrap, which attaches Token Auth
  and persists its first token in the claim's transaction).

The identity writes bring other domains into this domain's transaction (see `../../AGENTS.md`), all in
`IdentityLifecycle`: Access Control's `membershipService.within(tx)` for the org and project memberships, role
changes and metadata (`replaceAttributes`), and, for a project identity delete, `removeMembers` with the admin the
product must keep; Alerting's `alertLifecycleService.within(tx).deleteAlertsForDeletedResource` on delete; and, for the
v1 create's seat limit, `organizationsService.within(tx).lockAndCountBillableOrgActors`. The delete writes the
identity-wide revocation marker in the same transaction (`accessTokenService.within(tx).insertIdentityRevocation`)
and bumps the revocation version after it commits.

- EE `authTemplateLinks.within(tx).assertUnchangedForLink`: the template lock that keeps the template-then-auth-row
  order.

## Reading identities from outside the domain

Code outside Machine Identities reads identities only through `domains.machineIdentities.identityService`
(`TIdentityService` from `ce/module.ts`), never the `identities` table: `findById` (null for a missing or non-uuid id),
`findByIds` (unordered, unknown ids left out) and `searchByName` (every org's identities, so only for an instance
admin). It counts no product's identities: those counts belong to the product or to Projects Core. A legacy read that must run on the caller's Knex transaction uses
`within(sealKnexTransaction(tx)).findById`, only when `tx?.isTransaction`, since `sealKnexTransaction` throws on the
pool. Memoize under `requestMemoKeys.identityFindById` the row (`(await findById(id))?.toJSON()`), never the
`Identity`: other readers of that key expect the row shape. Access token types (`TIdentityAccessTokenJwtPayload`,
`AccessTokenClaims`) come from `ce/module.ts`.

## Reads of other domains' data

Compose another domain's data in code through its service; never join its tables for a new read.
`IdentityDirectory` (`ce/services/helpers/identity-directory.ts`) joins an identity from this domain's tables with
Access Control's `membershipService.getMember` (org-member checks, identity memberships with roles) and
`listAttributes` (metadata, not narrowed to an org). `IdentityService` takes live projects from
`projectsService.listOrgProjects`, the root org from
`organizationsService.findRootOrganization`, and the counts and id sets it needs from `membershipService`
(`countIdentitiesInProjects`, `listIdentitiesWithActiveOrgAccess`, `listDirectIdentityIds`). `CredentialAlertStore`
keeps a scan to identities the alert's org owns, and the alert provider then drops identities with no row of their own
in the org (and project) through `listDirectIdentityIds`.

The paged identity listings live in Org Management and Project Management (see their AGENTS.md), not here. This domain
only answers them from its own tables: `listIdentityFacts` (identities by id) and
`listIdentityAuthMethods`. Identity membership reads (`findIdentityMembership`, `listAvailableIdentities`,
`listLockedAuthMethods`, `withLockedAuthMethods`) are on `identityService` with no permission checks too: Org Management
and Project Management authorize, then read through them.

## EE: auth templates

`ee/` owns `identity_auth_templates` and serves `/api/v1/identity-templates` (`ee/router/identity-template-router.ts`,
re-exported through `domains.ts`). `AuthTemplateService` is also the `TAuthTemplateResolver` the CE Kubernetes, OIDC
and LDAP methods link through, so never call it from CE code directly. A template edit or delete writes linked configs
only through `TTemplateLinkedConfigStore.applyTemplateFields` / `unlinkTemplate` on the CE method stores, scoped to the
identity ids it checked edit-auth on; keep that scoping, since the privilege check does not rest on the row lock alone.
`updateTemplate` and `deleteTemplate` take the template row `FOR UPDATE` as the transaction's first statement and
re-read usages under it (409 via `AuthTemplate.assertNoLinksSince` when an identity was linked meanwhile). The service
returns a `TAuthTemplatePropagation` and the router audits each config as an `UPDATE_IDENTITY_*_AUTH` event before the
template event, so a new write path must return one too. `AUTH_TEMPLATE_FIELD_KEYS` must list exactly the keys of each
method's request schema (`auth-template-schemas.test.ts` enforces it), or the service refuses a field the route
accepted. URL checks go through `TTemplateUrlGuard` (`ee/clients/template-url-guard`), never through the URL validator
directly.
