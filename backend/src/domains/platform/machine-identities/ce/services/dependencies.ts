import type { ConnectionOptions } from "node:tls";

import { IdentityAuthMethod, ProjectType, TemporaryPermissionMode } from "@app/db/schemas";
import { TActorContext, TPrincipalActor } from "@app/domains/lib/actor-context";
import { TReadOptions } from "@app/domains/lib/data-access";
import { TStoreLocks, TTransaction } from "@app/domains/lib/transactions";
import { ActorGrants, Permission, TRetainRole } from "@app/domains/platform/access-control/ce/module";
import { OrgPermissionIdentityActions } from "@app/domains/platform/organizations/ce/module";
import { ProjectPermission, ProjectPermissionSet } from "@app/domains/platform/projects/ce/module";
import { TSearchResourceOperator } from "@app/lib/search-resource/search";
import { OrderByDirection } from "@app/lib/types";

import { AccessToken } from "../models/access-token";
import {
  AccessTokenClaims,
  TCertificateConfirmation,
  TIdentityAccessTokenJwtPayload
} from "../models/access-token-claims";
import { AccessTokenPolicy, MissingTtlFallback, TrustedIpsSubject, TTrustedIp } from "../models/access-token-policy";
import { TAuthMethodConfig } from "../models/auth-method-config";
import { Identity, TIdentityRecord } from "../models/identity";
import { IdentityAuthMethodChange } from "../models/identity-events";
import { TLockoutState } from "../models/lockout-policy";
import { RevocationDenyReason, RevocationMarker, TRevocationCheckedToken } from "../models/revocation-marker";
import type { TAliCloudAuthStore } from "./alicloud-auth/dependencies";
import type { TAwsAuthStore } from "./aws-auth/dependencies";
import type { TAzureAuthStore } from "./azure-auth/dependencies";
import type { TGcpAuthStore } from "./gcp-auth/dependencies";
import type { TIdentityMembershipListingStore, TIdentityMembershipReads } from "./identity-memberships/dependencies";
import type { TJwtAuthStore } from "./jwt-auth/dependencies";
import type { TKubernetesAuthStore } from "./kubernetes-auth/dependencies";
import type { TLdapAuthStore } from "./ldap-auth/dependencies";
import type { TOciAuthStore } from "./oci-auth/dependencies";
import type { TOidcAuthStore } from "./oidc-auth/dependencies";
import type { TSpiffeAuthStore } from "./spiffe-auth/dependencies";
import type { TTlsCertAuthStore } from "./tls-cert-auth/dependencies";
import type { TTokenAuthStore } from "./token-auth/dependencies";
import type { TClientSecretStore, TUniversalAuthStore } from "./universal-auth/dependencies";

// Each auth method keeps its own types next to its service; they are re-exported here so callers import from one place.
export type * from "./alert-provider/dependencies";
export type * from "./alicloud-auth/dependencies";
export type * from "./aws-auth/dependencies";
export type * from "./azure-auth/dependencies";
export type * from "./gcp-auth/dependencies";
export type * from "./identity-memberships/dependencies";
export type * from "./oci-auth/dependencies";
export type * from "./auth-template-links/dependencies";
export type * from "./jwt-auth/dependencies";
export type * from "./kubernetes-auth/dependencies";
export type * from "./oidc-auth/dependencies";
export type * from "./outbound/dependencies";
export type * from "./spiffe-auth/dependencies";
export type * from "./ldap-auth/dependencies";
export type * from "./tls-cert-auth/dependencies";
export type * from "./token-auth/dependencies";
export type * from "./universal-auth/dependencies";

export type TIdentityStore = {
  findById(identityId: string, options?: TReadOptions): Promise<Identity | null>;
  // In no particular order; ids with no identity are left out.
  findByIds(identityIds: string[], options?: TReadOptions): Promise<Identity[]>;
  // Every identity of every org whose name contains the search term, case-insensitively, ordered by name.
  searchByName(input: TIdentityNameSearch, options?: TReadOptions): Promise<{ identities: Identity[]; total: number }>;
  // Identities in the org's live V3 Secrets Management projects through an active membership, directly or through a
  // group. Reads Access Control's memberships and Projects' projects.
  countSecretManagerProjectIdentities(orgId: string, options?: TReadOptions): Promise<number>;
  insert(identity: Identity): Promise<void>;
  // Writes the name and delete protection; the table's trigger moves updatedAt.
  update(identity: Identity): Promise<void>;
  // False when there was no such identity.
  deleteById(identityId: string): Promise<boolean>;
};

// The trusted IPs of the identity's row in the method's table, null when it has none. Always reads the primary: it
// authorizes a request and must see an allowlist an admin just narrowed.
export type TAuthMethodTrustedIps = {
  findTrustedIpsByAuthMethod(identityId: string, authMethod: IdentityAuthMethod): Promise<TTrustedIp[] | null>;
};

export type TAccessTokenWithIdentity = {
  token: AccessToken;
  identityOrgId: string;
  identityName: string;
};

export type TAccessTokenStore = {
  // Only Token Auth and the instance admin bootstrap persist a row; every other token exists only as its JWT.
  insert(token: AccessToken): Promise<void>;
  // With the identity's org and name, which a legacy token without full claims needs to renew or authenticate.
  findById(tokenId: string, options?: TReadOptions): Promise<TAccessTokenWithIdentity | null>;
  // A persisted token of the method; null when there is none, or when activeOnly and it is revoked.
  findForAuthMethod(
    input: { tokenId: string; authMethod: IdentityAuthMethod; activeOnly?: boolean },
    options?: TReadOptions
  ): Promise<AccessToken | null>;
  // The identity's persisted tokens of the method, most recently updated first.
  listForAuthMethod(
    input: { identityId: string; authMethod: IdentityAuthMethod; offset: number; limit: number },
    options?: TReadOptions
  ): Promise<AccessToken[]>;
  // Writes the name and the revoked flag. The row as stored, null when it is gone.
  update(token: AccessToken): Promise<AccessToken | null>;
  // The number of rows deleted.
  deleteForAuthMethod(input: { identityId: string; authMethod: IdentityAuthMethod }): Promise<number>;
  // One batch of rows that can no longer authenticate (revoked, out of uses, past their TTL at `now`), for the cleanup
  // cron. Run it in a transaction: it bounds its own statement time. The number of rows deleted.
  deleteExpiredBatch(input: { now: Date; limit: number }): Promise<number>;
};

export type TRevocationStore = {
  // Upserts on id, so a second identity-wide revocation moves its revokedAt forward.
  insert(marker: RevocationMarker): Promise<void>;
  // Only scoped markers can be removed: an org membership can be restored, nothing else can be undone.
  deleteByScope(input: { identityId: string; scope: string }): Promise<void>;
  // Unexpired markers that may block the token, in no particular order and possibly repeated. Always reads the primary:
  // it runs on a verdict cache miss or with Redis down, where a lagging replica would let a revoked token through.
  findActiveForToken(input: { tokenId: string; identityId: string; scopes: string[] }): Promise<RevocationMarker[]>;
  // One batch of expired markers, for the cleanup cron. Run it in a transaction: it bounds its own statement time. The
  // number of markers deleted.
  deleteExpiredBatch(limit: number): Promise<number>;
};

// One auth method's config table. Every method's store has these; a method adds its own lookups.
export type TAuthMethodStore<TConfig extends TAuthMethodConfig> = {
  findByIdentityId(identityId: string, options?: TReadOptions): Promise<TConfig | null>;
  // insert and update return the row as stored, so a response carries the table's own timestamps.
  insert(config: TConfig): Promise<TConfig>;
  update(config: TConfig): Promise<TConfig>;
  // The deleted row, null when the identity had none.
  deleteByIdentityId(identityId: string): Promise<TConfig | null>;
  // The trusted IPs of the identity's row, null when it has none. Always reads the primary: it authorizes a request
  // and must see an allowlist an admin just narrowed.
  findTrustedIps(identityId: string): Promise<TTrustedIp[] | null>;
};

// What token validation reads a migrated method's trusted IPs through; methods still in IdentityStore are left out.
export type TTrustedIpsReaders = Record<
  IdentityAuthMethod,
  Pick<TAuthMethodStore<TAuthMethodConfig>, "findTrustedIps">
>;

export type TMachineIdentitiesStores = {
  identityStore: TIdentityStore;
  accessTokenStore: TAccessTokenStore;
  revocationStore: TRevocationStore;
  universalAuthStore: TUniversalAuthStore;
  clientSecretStore: TClientSecretStore;
  tokenAuthStore: TTokenAuthStore;
  awsAuthStore: TAwsAuthStore;
  gcpAuthStore: TGcpAuthStore;
  azureAuthStore: TAzureAuthStore;
  aliCloudAuthStore: TAliCloudAuthStore;
  ociAuthStore: TOciAuthStore;
  jwtAuthStore: TJwtAuthStore;
  oidcAuthStore: TOidcAuthStore;
  spiffeAuthStore: TSpiffeAuthStore;
  kubernetesAuthStore: TKubernetesAuthStore;
  tlsCertAuthStore: TTlsCertAuthStore;
  ldapAuthStore: TLdapAuthStore;
  locks: TStoreLocks;
};

// The caches' key names, TTLs and value shapes are frozen: pods of the previous release read and write the same
// entries. Redis errors propagate unless a method says otherwise; a caller that fails open catches them.

// What the revocation verdict cache holds: `deny` alone for a permanent refusal, `v` alone for an allow, both for a
// membership refusal. A verdict carrying `v` holds only while the identity's revocation version still equals it.
export type TRevocationVerdict = { deny?: RevocationDenyReason; v?: number };

export type TRevocationCache = {
  // Two reads, not one MGET, so it works on Redis Cluster: the version from the primary, the verdict from a replica.
  // An unreadable verdict is null.
  findVersionAndVerdict(
    token: TRevocationCheckedToken
  ): Promise<{ version: number | null; verdict: TRevocationVerdict | null }>;
  // Seeds the version from the clock when it is missing, keeping a concurrent bump, then reads back what stuck. Null
  // only when the read back finds nothing.
  seedVersion(identityId: string): Promise<number | null>;
  // Stored under a jittered TTL.
  putVerdict(token: TRevocationCheckedToken, verdict: TRevocationVerdict): Promise<void>;
  // Makes every cached verdict that carries a version stale.
  bumpVersion(identityId: string): Promise<void>;
};

export type TTokenUsesCache = {
  // Null when there is no counter (unlimited, or Redis lost it) or its value does not parse.
  findRemaining(input: { identityId: string; tokenId: string }): Promise<number | null>;
  setRemaining(input: {
    identityId: string;
    tokenId: string;
    usesRemaining: number;
    ttlSeconds: number;
  }): Promise<void>;
  // Writes the counter only when it is missing, so concurrent first uses of a token seed it once and then each take a
  // use with decrement.
  seedRemainingIfMissing(input: {
    identityId: string;
    tokenId: string;
    usesRemaining: number;
    ttlSeconds: number;
  }): Promise<void>;
  // Null when the counter is gone. Can go below zero.
  decrement(input: { identityId: string; tokenId: string }): Promise<number | null>;
};

export type TTrustedIpCache = {
  // Reads the primary Redis, since a replica can lag behind an invalidation. A Redis failure falls back to load.
  getOrLoad(
    input: { identityId: string; authMethod: string },
    load: () => Promise<TTrustedIp[] | null>
  ): Promise<TTrustedIp[] | null>;
  // Deletes now and again a second later, for a request that missed the cache before the delete and writes the old
  // list back. Never throws.
  invalidate(input: { identityId: string; authMethod: string }): Promise<void>;
};

// One identity, auth method and slug: the UA client ID or the LDAP username.
export type TLockoutSelector = { identityId: string; authMethod: string; slug: string };

export type TLockoutLockSettings = {
  durationMs: number;
  retryCount: number;
  retryDelayMs: number;
  retryJitterMs: number;
};

export type TLockoutCache = {
  // Reads the primary. An unreadable entry is undefined, so it never fails the login it is read for.
  find(selector: TLockoutSelector): Promise<TLockoutState | undefined>;
  // The counter and the lockout share one key and one TTL; only a locked state is indexed.
  save(selector: TLockoutSelector, state: TLockoutState, expiryInSeconds: number): Promise<void>;
  clear(selector: TLockoutSelector): Promise<void>;
  // The number of lockouts cleared.
  clearForAuthMethod(input: { identityId: string; authMethod: string }): Promise<number>;
  // The auth methods with a lockout running now.
  listLockedAuthMethods(identityId: string): Promise<string[]>;
  // Runs work under the selector's lock. Throws RateLimitedError "Failed to acquire lock: rate limit exceeded" only
  // when the lock cannot be taken; errors from work pass through. The lock is released either way.
  withLock<T>(selector: TLockoutSelector, settings: TLockoutLockSettings, work: () => Promise<T>): Promise<T>;
};

// Signs and verifies identity access token JWTs with AUTH_SECRET. verify throws jsonwebtoken's own errors, which the
// error handler answers as 403 TokenError.
export type TAccessTokenSigner = {
  sign(claims: AccessTokenClaims, ttlSeconds: number): string;
  verify(accessToken: string): TIdentityAccessTokenJwtPayload;
};

export type TLastLoginDebounceCache = {
  // True for the first login of the identity in the debounce window: that one records the last login.
  claim(identityId: string): Promise<boolean>;
};

// Secrets Management's folder grants, for the privilege boundary on a project identity. Secrets is built after this
// domain, so createDomains hands it in through MachineIdentitiesModule.register.
export type TFolderGrantPermissions = {
  getProjectPermissionWithFolderGrants(input: { actor: TActorContext; projectId: string }): Promise<ProjectPermission>;
  getFolderGrantPermissions(input: {
    target: TPrincipalActor;
    projectId: string;
    grants: ActorGrants;
  }): Promise<Permission<ProjectPermissionSet>[]>;
};

// What a project's product lets its members hold, which Project Management decides. It is built after this domain, so
// createDomains hands it in through MachineIdentitiesModule.register.
export type TProjectMemberPolicy = {
  // RuleViolationError "<Product> only supports Admin and Member roles." for a product that allows only those.
  assertAllowsRoleSlugs(projectType: string | null | undefined, roles: { role: string }[]): void;
  // The admin role the project must keep a holder of, or undefined when its product has no such rule.
  retainAdminIn(project: { id: string; type?: string | null }): TRetainRole | undefined;
};

export type TMachineIdentitiesDependents = {
  folderGrantPermissions: TFolderGrantPermissions;
  projectMemberPolicy: TProjectMemberPolicy;
};

export type TIdentityLdapServer = {
  url: string;
  bindDN: string;
  bindPass: string;
  caCert?: string;
  clientCertificate?: string;
  clientKeyCertificate?: string;
};

export type TIdentityLdapTlsOptions = Pick<
  ConnectionOptions,
  "ca" | "cert" | "key" | "servername" | "checkServerIdentity"
>;

// User Federation's LDAP client, which checks every address it connects to.
export type TIdentityLdapClient = {
  // True when the service account binds. A refused address or unparseable TLS material is a RuleViolationError.
  testConnection(server: TIdentityLdapServer): Promise<boolean>;
  // The URL with its host pinned to a checked address. Hand the result to the LDAP library instead of the saved URL.
  pinTarget(
    url: string,
    tlsOptions: TIdentityLdapTlsOptions | undefined
  ): Promise<{ url: string; tlsOptions: TIdentityLdapTlsOptions | undefined }>;
};

// Frozen: the values the identity_auth_templates.authMethod column holds.
export enum AuthTemplateMethod {
  Ldap = "ldap",
  Kubernetes = "kubernetes",
  Oidc = "oidc"
}

export type TLinkedAuthTemplate = {
  id: string;
  name: string;
  authMethod: AuthTemplateMethod;
  updatedAt: Date;
  // Decrypted.
  fields: Record<string, unknown>;
  // A Kubernetes template's gateway lives in columns, not in its fields: gatewayId is the retired gateway column, which
  // a template may still be pinned to. Null for the other methods.
  gatewayId: string | null;
  gatewayV2Id: string | null;
  gatewayPoolId: string | null;
};

export type TAuthTemplateLinksTransaction = {
  // Locks the template for share and refuses it when it was deleted (EntityNotFoundError "Auth template '<name>' was
  // deleted while this request was in progress") or changed (StateConflictError "Auth template '<name>' was modified while
  // this request was in progress. Retry the request.") since it was resolved.
  assertUnchangedForLink(template: Pick<TLinkedAuthTemplate, "id" | "name" | "updatedAt">): Promise<void>;
};

// Machine identity auth templates are EE; the EE module fills this in. Without it a method refuses a templateId.
export type TAuthTemplateLinks = {
  // In order, as legacy: the plan check ("Failed to use identity auth template due to plan restriction. Upgrade plan to
  // access machine identity auth templates."), the AttachTemplates permission, then the template in the org with this
  // method (EntityNotFoundError "<notFoundLabel> auth template with ID '<templateId>' not found" otherwise).
  // isAlreadyLinked skips only the plan check: re-sending the template a config already links is no new use of the
  // feature, so routine edits keep working after the org's plan drops it.
  resolveForLink(input: {
    actor: TActorContext;
    orgId: string;
    templateId: string;
    authMethod: AuthTemplateMethod;
    notFoundLabel: string;
    isAlreadyLinked?: boolean;
  }): Promise<TLinkedAuthTemplate>;
  // The name of a template in the org, with no permission or plan check: the audit log of an update names the template
  // an identity stays linked to. Undefined when it is gone.
  findName(input: { orgId: string; templateId: string }): Promise<string | undefined>;
  within(tx: TTransaction): TAuthTemplateLinksTransaction;
};

export type TIdentityAuthClaims = TIdentityAccessTokenJwtPayload["identityAuth"];

export type TIssueAccessTokenInput = {
  identityId: string;
  identityName: string;
  authMethod: IdentityAuthMethod;
  // The org the token is scoped to and its root and parent, as the JWT carries them.
  orgId: string;
  rootOrgId: string;
  parentOrgId: string;
  // Set when the identity logged in to a sub-organization.
  subOrganizationId: string | null;
  policy: AccessTokenPolicy;
  clientSecretId?: string;
  identityAuth?: TIdentityAuthClaims;
  cnf?: TCertificateConfirmation;
};

export type TIssuedAccessToken = {
  accessToken: string;
  identityAccessToken: AccessToken;
};

// What inject-identity puts on the request.
export type TValidatedAccessToken = {
  identityId: string;
  identityName: string;
  name: string;
  orgId: string;
  rootOrgId: string;
  parentOrgId: string;
  orgName: string | undefined;
  authMethod: IdentityAuthMethod;
};

// DB only. A persisted token's uses counter is seeded by its first use, as after a Redis flush, so a rolled back
// transaction leaves nothing in Redis.
export type TAccessTokenTransaction = {
  // Token Auth and the instance admin bootstrap: the token's row commits with the caller's other writes.
  issuePersisted(input: TIssueAccessTokenInput & { name: string | null }): Promise<TIssuedAccessToken>;
  // Refuses every token of the identity issued before now. The caller bumps the revocation version after commit.
  insertIdentityRevocation(identityId: string): Promise<void>;
  // Refuses the identity's tokens scoped to the org, issued before now. The caller bumps the version after commit.
  insertOrgMembershipRevocation(input: { identityId: string; orgId: string }): Promise<void>;
  removeOrgMembershipRevocations(input: { identityId: string; orgId: string }): Promise<void>;
  // Refuses the identity's tokens issued through the method before now. The caller bumps the version after commit.
  insertAuthMethodRevocation(input: { identityId: string; authMethod: IdentityAuthMethod }): Promise<void>;
};

export type TAccessTokenService = {
  issue(input: TIssueAccessTokenInput): Promise<TIssuedAccessToken>;
  renew(input: {
    accessToken: string;
    clientCertificate?: string;
  }): Promise<{ accessToken: string; expiresIn: number; accessTokenMaxTTL: number }>;
  revoke(
    accessToken: string
  ): Promise<{ revokedToken: { id: string; identityId: string; isAccessTokenRevoked: true } }>;
  // The hot path, for every request an identity token authenticates.
  validate(input: {
    token: TIdentityAccessTokenJwtPayload;
    ipAddress?: string;
    clientCertificate?: string;
  }): Promise<TValidatedAccessToken>;
  // Refuses one token by id until expiresAt, then bumps the version.
  revokeToken(input: { tokenId: string; identityId: string; expiresAt: Date }): Promise<void>;
  revokeAllForIdentity(identityId: string): Promise<void>;
  revokeAllForClientSecret(input: { identityId: string; clientSecretId: string }): Promise<void>;
  revokeAllForAuthMethod(input: { identityId: string; authMethod: IdentityAuthMethod }): Promise<void>;
  // Best effort: a failure is logged and only defers enforcement to the verdict TTL.
  bumpRevocationVersion(identityId: string): Promise<void>;
  invalidateTrustedIps(input: { identityId: string; authMethod: IdentityAuthMethod }): Promise<void>;
  within(tx: TTransaction): TAccessTokenTransaction;
  // For the cleanup crons: delete, in batches, token rows that can no longer authenticate and markers that expired.
  // Each returns the number deleted and logs a batch that fails instead of throwing.
  pruneExpiredTokens(): Promise<number>;
  pruneExpiredRevocations(): Promise<number>;
};

// What a method's verifier proved about the caller.
export type TVerifiedLogin = {
  identityAuth?: TIdentityAuthClaims;
  cnf?: TCertificateConfirmation;
  // Universal Auth only: the client secret that matched, carried in the JWT and its revocation scope.
  clientSecretId?: string;
  // Runs once the sub-organization is resolved, before the token is issued: Universal Auth counts the client secret's
  // use here, so a login refused for its sub-organization does not spend one.
  onAuthorized?: () => Promise<void>;
};

// The details of a login refusal (AuthenticationRefusedError). The login routers read them for the LOGIN_*_FAILED audit
// log; reasonCode values are frozen (THROW-SITES.md lists them).
export type TIdentityAuthRefusal = {
  reasonCode: string;
  identityId?: string;
  orgId?: string | null;
  identityName?: string;
};

export type TLoginOrg = {
  id: string;
  name: string;
  slug: string;
  rootOrgId: string | null;
  parentOrgId: string | null;
};

// The org a token is scoped to, as its JWT carries it.
export type TTokenScope = {
  orgId: string;
  rootOrgId: string;
  parentOrgId: string;
  // Set when the identity logs in to a sub-organization, or belongs to one.
  subOrganizationId: string | null;
};

export type TLoginClient = {
  ipAddress?: string;
  userAgent?: string;
};

export type TIdentityLoginService = {
  // Loads the identity and its org, runs verify inside the metered block, resolves the sub-organization from
  // organizationSlug, records the last login and issues the token. Refusals are AuthenticationRefusedError with
  // TIdentityAuthRefusal details (see THROW-SITES.md).
  login(input: {
    identityId: string;
    authMethod: IdentityAuthMethod;
    organizationSlug?: string;
    // The noun of the frozen sub-org 404: Universal Auth's says "name", every other method's "slug".
    subOrganizationNoun?: "name" | "slug";
    policy: AccessTokenPolicy;
    // The caller's address and user agent, for the auth attempt metrics.
    client: TLoginClient;
    verify: (context: { identity: Identity; org: TLoginOrg }) => Promise<TVerifiedLogin>;
  }): Promise<TIssuedAccessToken & { identity: Identity }>;
  // The scope a token for the identity gets: the sub-organization organizationSlug names, which the identity must
  // reach, else its own org. Token Auth's token create resolves its scope here too.
  resolveScope(input: { identity: Identity; organizationSlug?: string }): Promise<TTokenScope>;
  // Stamps the identity's last login, at most once per debounce window.
  recordLogin(input: { identity: Identity; authMethod: IdentityAuthMethod }): Promise<void>;
};

export type TAuthMethodAction =
  | OrgPermissionIdentityActions.EditAuth
  | OrgPermissionIdentityActions.RevokeAuth
  | OrgPermissionIdentityActions.CreateToken
  | OrgPermissionIdentityActions.GetToken
  | OrgPermissionIdentityActions.DeleteToken;

// The identity a config change is made to, as seen through the actor's org.
export type TManagedIdentity = {
  identity: Identity;
  // The org of the membership the change is made through: the event and the audit log name it.
  orgId: string;
  // The auth methods the identity has now.
  authMethods: IdentityAuthMethod[];
};

export type TAuthMethodCredential = { id: string; name?: string | null };

export type TAuthMethodChange = {
  identity: Identity;
  orgId: string;
  authMethod: IdentityAuthMethod;
  change: IdentityAuthMethodChange;
  credential?: TAuthMethodCredential;
};

export type TAuthMethodAdminService = {
  // Loads the identity through its membership in the actor's org (EntityNotFoundError "Failed to find identity with ID
  // <id>"), refuses one the actor's org does not own (a parent org's), runs assertIdentityAuthAccessAllowed and then,
  // unless guardInstanceAdmin is false, the instance admin guard (the actor's principal decides who is an instance
  // admin).
  assertCanManage(input: {
    actor: TActorContext;
    identityId: string;
    action: TAuthMethodAction;
    // The privilege boundary's refusal message.
    baseMessage: string;
    guardInstanceAdmin?: boolean;
    // Replaces "Failed to find identity with ID <id>" where the legacy route answered another message.
    notFoundMessage?: string;
  }): Promise<TManagedIdentity>;
  // The same lookup with the plain identity Read or Edit permission (the project's for a project identity) instead of
  // the privilege boundary: reading a method's config and tokens, revoking one token, clearing lockouts. The instance
  // admin guard runs only when guardInstanceAdmin is true.
  assertCanAccess(input: {
    actor: TActorContext;
    identityId: string;
    action: OrgPermissionIdentityActions.Read | OrgPermissionIdentityActions.Edit;
    guardInstanceAdmin?: boolean;
  }): Promise<TManagedIdentity>;
  // The IP allowlisting plan check and the format check, per IP in order, for a list that is not the policy's own
  // (Universal Auth's client secret trusted IPs).
  parseTrustedIps(input: {
    orgId: string;
    trustedIps: { ipAddress: string }[];
    subject: TrustedIpsSubject;
  }): Promise<TTrustedIp[]>;
  // The TTL rules, then the IP allowlisting plan check on the trusted IPs sent.
  validatePolicy(input: {
    orgId: string;
    trustedIps?: { ipAddress: string }[];
    trustedIpsSubject: TrustedIpsSubject;
    policy: Partial<Omit<ReturnType<AccessTokenPolicy["toJSON"]>, "accessTokenTrustedIps">>;
    // Absent when attaching: the policy is checked on its own.
    existing?: { policy: AccessTokenPolicy; missingTtlFallback: MissingTtlFallback };
  }): Promise<AccessTokenPolicy>;
  // Runs the method's write in a transaction and emits identity.authentication.auth-method-changed in it. Removing the
  // method also deletes its persisted tokens in the transaction and runs afterRevoke after commit; adding or updating
  // it drops its trusted IP cache after commit.
  // credential may be read from what write returns, for a credential whose id the write generates.
  runChange<T>(
    change: Omit<TAuthMethodChange, "credential"> & {
      actor: TActorContext;
      credential?: TAuthMethodCredential | ((written: T) => TAuthMethodCredential);
    },
    write: (ctx: { stores: TMachineIdentitiesStores; tx: TTransaction }) => Promise<T>
  ): Promise<T>;
  // After a method's row is gone: refuses the tokens it issued and drops its trusted IP cache.
  afterRevoke(input: { identityId: string; authMethod: IdentityAuthMethod }): Promise<void>;
};

export type TIdentityNameSearch = { searchTerm: string; limit: number; offset: number };

export type TIdentityTransaction = {
  // Reads on the caller's transaction, for a legacy read that runs inside one.
  findById(identityId: string): Promise<Identity | null>;
  createIdentity(input: {
    name: string;
    orgId: string;
    projectId?: string | null;
    hasDeleteProtection?: boolean;
  }): Promise<Identity>;
  // Attaches Token Auth with the policy and issues its first token, named.
  attachTokenAuth(input: {
    identity: Identity;
    policy: AccessTokenPolicy;
    tokenName: string;
    orgId: string;
    rootOrgId: string;
    parentOrgId: string;
  }): Promise<TIssuedAccessToken>;
};

export enum OrgIdentityOrderBy {
  Name = "name",
  Role = "role"
}

// Only the v2 search joins memberships and can sort by last login; the v1 routes keep OrgIdentityOrderBy so they refuse
// lastLogin at validation.
export enum OrgIdentitySearchOrderBy {
  Name = "name",
  Role = "role",
  LastLogin = "lastLogin"
}

export enum SearchIdentitiesScope {
  OrganizationScope = "organization",
  ProjectScope = "project"
}

export type TIdentitySearchFilter = Partial<{
  name: Omit<TSearchResourceOperator, "number">;
  role: Omit<TSearchResourceOperator, "number">;
}>;

export type TIdentityMetadata = { id: string; key: string; value: string };

export type TIdentityWithMetadata = TIdentityRecord & { metadata: TIdentityMetadata[] };

export type TIdentityDetails = TIdentityWithMetadata & { authMethods: IdentityAuthMethod[] };

// An org-scope membership of an identity, as the v1 routes return it. One role per row: the v1 API predates multiple.
export type TOrgIdentityMembership = {
  id: string;
  identityId: string;
  orgId: string;
  role: string;
  roleId: string | null;
  createdAt: Date;
  updatedAt: Date;
  lastLoginAuthMethod: string | null;
  lastLoginTime: Date | null;
  customRole?: { id: string; name: string; slug: string; permissions: unknown; description: string | null };
  identity: {
    id: string;
    name: string;
    hasDeleteProtection: boolean;
    orgId: string;
    authMethods: IdentityAuthMethod[];
  };
  metadata: TIdentityMetadata[];
};

export type TIdentityMembershipRole = {
  id: string;
  role: string;
  customRoleId: string | null;
  customRoleName: string | null;
  customRoleSlug: string | null;
  customRoleDescription?: string | null;
  isTemporary: boolean;
  temporaryMode: string | null;
  temporaryRange: string | null;
  temporaryAccessStartTime: Date | null;
  temporaryAccessEndTime: Date | null;
};

// An org or project membership of an identity, as the v2 search returns it.
export type TScopedIdentityMembership = {
  id: string;
  identityId: string;
  scope: SearchIdentitiesScope;
  orgId: string;
  projectId: string | null;
  createdAt: Date;
  updatedAt: Date;
  lastLoginTime: Date | null;
  lastLoginAuthMethod: string | null;
  project: { id: string; name: string; slug: string; type: string } | null;
  identity: {
    id: string;
    name: string;
    hasDeleteProtection: boolean;
    orgId: string;
    authMethods: IdentityAuthMethod[];
  };
  roles: TIdentityMembershipRole[];
};

export type TScopedIdentityRef = {
  id: string;
  identityId: string;
  scope: SearchIdentitiesScope;
  projectId: string | null;
};

export type TIdentityProjectMembership = {
  id: string;
  identityId: string;
  createdAt: Date;
  updatedAt: Date;
  identity: { id: string; name: string; hasDeleteProtection: boolean; authMethods: IdentityAuthMethod[] };
  project: { id: string; name: string; type: string };
  roles: Omit<TIdentityMembershipRole, "customRoleDescription">[];
};

export type TIdentityRootOrg = { id: string; name: string; slug: string; role: string };

// Which memberships the v2 search reads: org rows of identities that are not project-owned (a parent org's identity
// invited in included), and project rows of identities a project owns in one of accessibleProjectIds. An org identity
// that is only assigned to a project shows under the org.
export type TScopedIdentitySearch = {
  orgId: string;
  scope: SearchIdentitiesScope[];
  accessibleProjectIds: string[];
  searchFilter?: TIdentitySearchFilter;
};

export type TPage = { limit?: number; offset?: number };

export type TOrgMemberIdentity = { identity: TIdentityRecord; authMethods: IdentityAuthMethod[] };

// Read-only listings that join tables other domains own (memberships, roles, projects, organizations, the auth method
// tables); the domain AGENTS.md declares them. Every read goes to a replica unless options say otherwise.
export type TIdentityListingStore = TIdentityMembershipListingStore & {
  listOrgIdentityMemberships(
    input: TPage & {
      orgId: string;
      identityId?: string;
      orderBy?: OrgIdentityOrderBy;
      orderDirection?: OrderByDirection;
      search?: string;
    },
    options?: TReadOptions
  ): Promise<TOrgIdentityMembership[]>;
  countOrgIdentityMemberships(input: { orgId: string; search?: string }, options?: TReadOptions): Promise<number>;
  searchOrgIdentityMemberships(
    input: TPage & {
      orgId: string;
      orderBy?: OrgIdentityOrderBy;
      orderDirection?: OrderByDirection;
      searchFilter?: TIdentitySearchFilter;
    },
    options?: TReadOptions
  ): Promise<{ docs: TOrgIdentityMembership[]; totalCount: number }>;
  searchScopedIdentityMemberships(
    input: TPage & TScopedIdentitySearch & { orderBy?: OrgIdentitySearchOrderBy; orderDirection?: OrderByDirection },
    options?: TReadOptions
  ): Promise<{ docs: TScopedIdentityMembership[]; totalCount: number }>;
  countScopedIdentityMemberships(
    input: TScopedIdentitySearch,
    options?: TReadOptions
  ): Promise<{ organization?: number; project?: number }>;
  // Only what a per-identity permission check reads, for counting under conditional rules.
  listScopedIdentityRefs(input: TScopedIdentitySearch, options?: TReadOptions): Promise<TScopedIdentityRef[]>;
  // An identity with an org membership in orgId, whichever org or project owns it, and the auth methods it has.
  findOrgMemberIdentity(
    input: { identityId: string; orgId: string },
    options?: TReadOptions
  ): Promise<TOrgMemberIdentity | null>;
  // projectId null reads an org-owned identity, a project id an identity that project owns.
  findIdentityDetails(
    input: { identityId: string; orgId: string; projectId: string | null },
    options?: TReadOptions
  ): Promise<TIdentityDetails | null>;
  listIdentities(
    input: TPage & { orgId: string; projectId: string | null; search?: string },
    options?: TReadOptions
  ): Promise<{ docs: TIdentityWithMetadata[]; count: number }>;
  listIdentityProjectMemberships(
    input: TPage & {
      identityId: string;
      orgId: string;
      search?: string;
      orderDirection?: OrderByDirection;
      excludeProjectType?: ProjectType;
    },
    options?: TReadOptions
  ): Promise<{ identityMemberships: TIdentityProjectMembership[]; totalCount: number }>;
  // The root org the identity has an org membership in.
  findIdentityRootOrg(identityId: string, options?: TReadOptions): Promise<TIdentityRootOrg | undefined>;
  // Projects not pending deletion.
  listOrgProjectIds(orgId: string, options?: TReadOptions): Promise<string[]>;
  // Projects not pending deletion where the actor has a membership, its own or a group's.
  listActorProjectIds(input: { actor: TPrincipalActor; orgId: string }, options?: TReadOptions): Promise<string[]>;
};

export type TIdentityMetadataInput = { key: string; value: string }[];

export type TCreateProjectIdentityRole =
  | { role: string; isTemporary: false }
  | {
      role: string;
      isTemporary: true;
      temporaryMode: TemporaryPermissionMode;
      temporaryRange: string;
      temporaryAccessStartTime: string;
    };

// The v1 routes: an org-owned identity with one org role.
export type TOrgIdentityMembershipService = {
  createOrgIdentityMembership(input: {
    actor: TActorContext;
    orgId: string;
    name: string;
    role: string;
    hasDeleteProtection: boolean;
    metadata?: TIdentityMetadataInput;
  }): Promise<TIdentityDetails>;
  // Renames, changes delete protection and replaces metadata only for an identity the actor's org owns; a parent org's
  // identity gets only its role changed here.
  updateOrgIdentityMembership(input: {
    actor: TActorContext;
    identityId: string;
    name?: string;
    role?: string;
    hasDeleteProtection?: boolean;
    metadata?: TIdentityMetadataInput;
  }): Promise<TIdentityWithMetadata>;
  // For an identity the actor's org owns. The legacy v1 delete removes a parent org's identity from the org itself.
  deleteOwnedOrgIdentity(input: { actor: TActorContext; identityId: string }): Promise<TIdentityRecord>;
  getOrgIdentityMembership(input: {
    actor: TActorContext;
    identityId: string;
  }): Promise<TOrgIdentityMembership & { identity: { activeLockoutAuthMethods: string[] } }>;
  listOrgIdentityMemberships(
    input: TPage & {
      actor: TActorContext;
      orgId: string;
      orderBy?: OrgIdentityOrderBy;
      orderDirection?: OrderByDirection;
      search?: string;
    }
  ): Promise<{ identityMemberships: TOrgIdentityMembership[]; totalCount: number }>;
  searchOrgIdentityMemberships(
    input: TPage & {
      actor: TActorContext;
      orderBy?: OrgIdentityOrderBy;
      orderDirection?: OrderByDirection;
      searchFilter?: TIdentitySearchFilter;
    }
  ): Promise<{
    identityMemberships: (TOrgIdentityMembership & { identity: { activeLockoutAuthMethods: string[] } })[];
    totalCount: number;
  }>;
  listIdentityProjectMemberships(
    input: TPage & {
      actor: TActorContext;
      identityId: string;
      search?: string;
      orderDirection?: OrderByDirection;
      excludeProjectType?: ProjectType;
    }
  ): Promise<{ identityMemberships: TIdentityProjectMembership[]; totalCount: number }>;
  // For the identity's own token: no permission check.
  getIdentityRootOrg(identityId: string): Promise<TIdentityRootOrg | undefined>;
};

// The v2 routes for org-owned identities, and the search across org and project scope.
export type TOrgIdentityService = {
  createOrgIdentity(input: {
    actor: TActorContext;
    name: string;
    hasDeleteProtection: boolean;
    metadata?: TIdentityMetadataInput;
  }): Promise<TIdentityDetails>;
  updateOrgIdentity(input: {
    actor: TActorContext;
    identityId: string;
    name?: string;
    hasDeleteProtection?: boolean;
    metadata?: TIdentityMetadataInput;
  }): Promise<TIdentityWithMetadata>;
  deleteOrgIdentity(input: { actor: TActorContext; identityId: string }): Promise<TIdentityRecord>;
  getOrgIdentity(input: {
    actor: TActorContext;
    identityId: string;
  }): Promise<TIdentityDetails & { activeLockoutAuthMethods: string[] }>;
  listOrgIdentities(
    input: TPage & { actor: TActorContext; search?: string }
  ): Promise<{ docs: TIdentityWithMetadata[]; count: number }>;
  searchIdentities(
    input: TPage & {
      actor: TActorContext;
      scope: SearchIdentitiesScope[];
      orderBy?: OrgIdentitySearchOrderBy;
      orderDirection?: OrderByDirection;
      searchFilter?: TIdentitySearchFilter;
    }
  ): Promise<{
    identityMemberships: (TScopedIdentityMembership & { identity: { activeLockoutAuthMethods: string[] } })[];
    totalCount: number;
  }>;
  // A number for every requested scope, zero for one the actor cannot read.
  countIdentities(input: {
    actor: TActorContext;
    scope: SearchIdentitiesScope[];
    searchFilter?: TIdentitySearchFilter;
  }): Promise<{ organization?: number; project?: number }>;
};

// The cross-domain surface, plus the router-facing CRUD for org-owned identities.
export type TIdentityService = TOrgIdentityMembershipService &
  TOrgIdentityService &
  TIdentityMembershipReads & {
    findById(identityId: string, options?: TReadOptions): Promise<Identity | null>;
    findByIds(identityIds: string[], options?: TReadOptions): Promise<Identity[]>;
    searchByName(input: TIdentityNameSearch): Promise<{ identities: Identity[]; total: number }>;
    countSecretManagerProjectIdentities(orgId: string): Promise<number>;
    within(tx: TTransaction): TIdentityTransaction;
  };

// Identities a project owns (identities.projectId), managed only from that project.
export type TProjectIdentityService = {
  createProjectIdentity(input: {
    actor: TActorContext;
    projectId: string;
    name: string;
    hasDeleteProtection: boolean;
    metadata?: TIdentityMetadataInput;
    roles?: TCreateProjectIdentityRole[];
  }): Promise<TIdentityDetails>;
  updateProjectIdentity(input: {
    actor: TActorContext;
    projectId: string;
    identityId: string;
    name?: string;
    hasDeleteProtection?: boolean;
    metadata?: TIdentityMetadataInput;
  }): Promise<TIdentityWithMetadata>;
  deleteProjectIdentity(input: {
    actor: TActorContext;
    projectId: string;
    identityId: string;
  }): Promise<TIdentityRecord>;
  getProjectIdentity(input: {
    actor: TActorContext;
    projectId: string;
    identityId: string;
  }): Promise<TIdentityDetails & { activeLockoutAuthMethods: string[] }>;
  listProjectIdentities(
    input: TPage & { actor: TActorContext; projectId: string; search?: string }
  ): Promise<{ docs: TIdentityWithMetadata[]; count: number }>;
};
