import { createLocalJWKSet, errors as joseErrors, jwtVerify } from "jose";

import { IdentityAuthMethod } from "@app/db/schemas";
import { TActorContext } from "@app/domains/lib/actor-context";
import { AuthenticationRefusedError, EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";
import { KmsDataKey, TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import { OrgPermissionIdentityActions } from "@app/domains/platform/organizations/ce/module";
import { logger } from "@app/lib/logger";

import { MissingTtlFallback, TrustedIpsSubject } from "../../models/access-token-policy";
import { Identity } from "../../models/identity";
import { IdentityAuthMethodChange } from "../../models/identity-events";
import {
  DEFAULT_BUNDLE_REFRESH_HINT_SECONDS,
  FIPS_APPROVED_JWT_ALGORITHMS,
  parseSpiffeBundleJwtAuthorities,
  SpiffeAuth,
  SpiffeTrustBundleProfile,
  TSpiffeAuthSettings,
  TSpiffeTrustBundleDistribution
} from "../../models/spiffe-auth";
import { TAuthMethodAdminService, TIdentityLoginService, TLoginClient, TOutboundUrlGuard } from "../dependencies";
import { authMethodChange } from "../helpers/auth-method-change";
import {
  TSpiffeAuthService,
  TSpiffeAuthSettingsInput,
  TSpiffeAuthStore,
  TSpiffeAuthWithOrg,
  TSpiffeBundleClient,
  TSpiffeKidMissCache
} from "./dependencies";

export type TSpiffeAuthServiceDeps = {
  spiffeAuthStore: Pick<TSpiffeAuthStore, "findByIdentityId" | "updateCachedBundle">;
  spiffeBundleClient: TSpiffeBundleClient;
  spiffeKidMissCache: TSpiffeKidMissCache;
  outboundUrlGuard: TOutboundUrlGuard;
  kmsDataKeyService: Pick<TKmsDataKeyService, "createCipherPairWithDataKey">;
  identityLoginService: Pick<TIdentityLoginService, "login">;
  authMethodAdminService: TAuthMethodAdminService;
};

const AUTH_METHOD = IdentityAuthMethod.SPIFFE_AUTH;
const changeOf = authMethodChange(AUTH_METHOD);

const JWT_SVID_NO_MATCHING_KEY_MESSAGE = "No key in the SPIFFE trust bundle matches the JWT-SVID signing key";

type TSvidVerification = { payload: Record<string, unknown> } | { failure: string };

// The trust bundle columns a distribution stores; the static bundle and the endpoint CA cert still in plaintext.
type TFlatTrustBundle = {
  configurationType: SpiffeTrustBundleProfile;
  caBundleJwks: string | null;
  bundleEndpointUrl: string | null;
  bundleEndpointCaCert: string | null;
  bundleRefreshHintSeconds: number | undefined;
};

const flattenTrustBundle = (distribution: TSpiffeTrustBundleDistribution): TFlatTrustBundle => {
  if (distribution.profile === SpiffeTrustBundleProfile.STATIC) {
    return {
      configurationType: distribution.profile,
      caBundleJwks: distribution.bundle,
      bundleEndpointUrl: null,
      bundleEndpointCaCert: null,
      bundleRefreshHintSeconds: undefined
    };
  }
  return {
    configurationType: distribution.profile,
    caBundleJwks: null,
    bundleEndpointUrl: distribution.endpointUrl,
    bundleEndpointCaCert: distribution.caCert || null,
    bundleRefreshHintSeconds: distribution.refreshHintSeconds
  };
};

// A JWT-SVID's claims once it verifies against the bundle, else the frozen reason it does not. A malformed bundle is
// refused as the request's fault, not the token's.
const verifyJwtSvid = async (
  jwtValue: string,
  jwksJson: string,
  allowedAudiences: string[]
): Promise<TSvidVerification> => {
  const jwks = createLocalJWKSet(parseSpiffeBundleJwtAuthorities(jwksJson));

  try {
    const { payload } = await jwtVerify(jwtValue, jwks, {
      audience: allowedAudiences,
      algorithms: FIPS_APPROVED_JWT_ALGORITHMS
    });
    return { payload: payload as Record<string, unknown> };
  } catch (error) {
    if (error instanceof joseErrors.JWTExpired) return { failure: "JWT-SVID has expired" };
    if (error instanceof joseErrors.JWSSignatureVerificationFailed) {
      return { failure: "JWT-SVID signature verification failed" };
    }
    if (error instanceof joseErrors.JWTClaimValidationFailed) return { failure: "JWT-SVID audience validation failed" };
    if (error instanceof joseErrors.JWKSNoMatchingKey) return { failure: JWT_SVID_NO_MATCHING_KEY_MESSAGE };
    return { failure: "JWT-SVID verification failed" };
  }
};

const withDecryptedBundle = (
  spiffeAuth: SpiffeAuth,
  orgId: string,
  decryptor: (input: { cipherTextBlob: Buffer }) => Buffer
): TSpiffeAuthWithOrg => {
  const caBundleJwks = spiffeAuth.encryptedCaBundleJwks
    ? decryptor({ cipherTextBlob: spiffeAuth.encryptedCaBundleJwks }).toString()
    : "";
  const caCert = spiffeAuth.encryptedBundleEndpointCaCert
    ? decryptor({ cipherTextBlob: spiffeAuth.encryptedBundleEndpointCaCert }).toString()
    : "";
  return {
    ...spiffeAuth.toJSON(),
    orgId,
    trustBundleDistribution: spiffeAuth.trustBundleDistribution(caBundleJwks, caCert)
  };
};

const refusal = (identity: Identity, message: string, reasonCode: string) =>
  new AuthenticationRefusedError({
    message,
    details: { reasonCode, identityId: identity.id, orgId: identity.orgId, identityName: identity.name }
  });

// SPIFFE Auth: a workload presents a JWT-SVID, verified against a static trust bundle or one fetched from a bundle
// endpoint and cached on the config.
export class SpiffeAuthService implements TSpiffeAuthService {
  constructor(private readonly deps: TSpiffeAuthServiceDeps) {}

  async login({
    identityId,
    jwt: jwtValue,
    organizationSlug,
    client
  }: {
    identityId: string;
    jwt: string;
    organizationSlug?: string;
    client: TLoginClient;
  }) {
    const spiffeAuth = await this.deps.spiffeAuthStore.findByIdentityId(identityId);
    if (!spiffeAuth) {
      throw new EntityNotFoundError({
        message: "SPIFFE auth method not found for identity, did you configure SPIFFE auth?"
      });
    }

    const issued = await this.deps.identityLoginService.login({
      identityId,
      authMethod: AUTH_METHOD,
      organizationSlug,
      policy: spiffeAuth.policy,
      client,
      verify: async ({ identity }) => {
        const { allowedAudiences } = spiffeAuth;
        const { jwksJson, fromCache } = await this.$resolveJwks({ spiffeAuth, orgId: identity.orgId });
        let verified = await verifyJwtSvid(jwtValue, jwksJson, allowedAudiences);

        // A key rotated since the bundle was cached: one login per cooldown refetches it and retries.
        if (
          "failure" in verified &&
          fromCache &&
          verified.failure === JWT_SVID_NO_MATCHING_KEY_MESSAGE &&
          (await this.deps.spiffeKidMissCache.claimRefresh(spiffeAuth.id))
        ) {
          const refreshed = await this.$resolveJwks({ spiffeAuth, orgId: identity.orgId, forceRefresh: true });
          verified = await verifyJwtSvid(jwtValue, refreshed.jwksJson, allowedAudiences);
        }

        if ("failure" in verified) throw refusal(identity, verified.failure, "jwt_svid_verification_failed");
        if (!spiffeAuth.allowsSvid(verified.payload)) throw refusal(identity, "Access denied", "spiffe_claims_invalid");
        return {};
      }
    });
    return { ...issued, spiffeAuth: spiffeAuth.toJSON() };
  }

  async attach({
    actor,
    identityId,
    trustDomain,
    allowedSpiffeIds,
    allowedAudiences,
    trustBundleDistribution,
    accessTokenTTL,
    accessTokenMaxTTL,
    accessTokenNumUsesLimit,
    accessTokenTrustedIps
  }: TSpiffeAuthSettingsInput & { actor: TActorContext; identityId: string }): Promise<TSpiffeAuthWithOrg> {
    const { authMethodAdminService } = this.deps;
    const managed = await authMethodAdminService.assertCanManage({
      actor,
      identityId,
      action: OrgPermissionIdentityActions.EditAuth,
      baseMessage: "Failed to add SPIFFE auth to identity with more privileged role"
    });
    if (managed.authMethods.includes(AUTH_METHOD)) {
      throw new RuleViolationError({ message: "Failed to add SPIFFE Auth to already configured identity" });
    }
    const policy = await authMethodAdminService.validatePolicy({
      orgId: managed.orgId,
      trustedIps: accessTokenTrustedIps,
      trustedIpsSubject: TrustedIpsSubject.AccessToken,
      policy: { accessTokenTTL, accessTokenMaxTTL, accessTokenNumUsesLimit }
    });

    const flatBundle = flattenTrustBundle(trustBundleDistribution);
    await this.$validateTrustBundle(trustBundleDistribution);

    const { encryptor } = await this.deps.kmsDataKeyService.createCipherPairWithDataKey({
      type: KmsDataKey.Organization,
      orgId: managed.orgId
    });
    const spiffeAuth = SpiffeAuth.create({
      identityId,
      policy,
      trustDomain,
      allowedSpiffeIds,
      allowedAudiences,
      configurationType: flatBundle.configurationType,
      encryptedCaBundleJwks: flatBundle.caBundleJwks
        ? encryptor({ plainText: Buffer.from(flatBundle.caBundleJwks) }).cipherTextBlob
        : null,
      bundleEndpointUrl: flatBundle.bundleEndpointUrl || null,
      encryptedBundleEndpointCaCert: flatBundle.bundleEndpointCaCert
        ? encryptor({ plainText: Buffer.from(flatBundle.bundleEndpointCaCert) }).cipherTextBlob
        : null,
      bundleRefreshHintSeconds: flatBundle.bundleRefreshHintSeconds || DEFAULT_BUNDLE_REFRESH_HINT_SECONDS
    });

    const stored = await authMethodAdminService.runChange(
      changeOf(managed, actor, IdentityAuthMethodChange.Added),
      ({ stores }) => stores.spiffeAuthStore.insert(spiffeAuth)
    );
    return {
      ...stored.toJSON(),
      orgId: managed.orgId,
      trustBundleDistribution: stored.trustBundleDistribution(
        flatBundle.caBundleJwks || "",
        flatBundle.bundleEndpointCaCert || ""
      )
    };
  }

  async update({
    actor,
    identityId,
    trustDomain,
    allowedSpiffeIds,
    allowedAudiences,
    trustBundleDistribution,
    accessTokenTTL,
    accessTokenMaxTTL,
    accessTokenNumUsesLimit,
    accessTokenTrustedIps
  }: Partial<TSpiffeAuthSettingsInput> & { actor: TActorContext; identityId: string }): Promise<TSpiffeAuthWithOrg> {
    const { authMethodAdminService } = this.deps;
    const managed = await authMethodAdminService.assertCanManage({
      actor,
      identityId,
      action: OrgPermissionIdentityActions.EditAuth,
      baseMessage: "Failed to update SPIFFE auth of identity with more privileged role"
    });
    const spiffeAuth = managed.authMethods.includes(AUTH_METHOD)
      ? await this.deps.spiffeAuthStore.findByIdentityId(identityId)
      : null;
    if (!spiffeAuth) throw new RuleViolationError({ message: "Failed to update SPIFFE Auth" });

    const policy = await authMethodAdminService.validatePolicy({
      orgId: managed.orgId,
      trustedIps: accessTokenTrustedIps,
      trustedIpsSubject: TrustedIpsSubject.AccessToken,
      policy: { accessTokenTTL, accessTokenMaxTTL, accessTokenNumUsesLimit },
      existing: { policy: spiffeAuth.policy, missingTtlFallback: MissingTtlFallback.ExistingTtl }
    });

    const { encryptor, decryptor } = await this.deps.kmsDataKeyService.createCipherPairWithDataKey({
      type: KmsDataKey.Organization,
      orgId: managed.orgId
    });
    const changes: Partial<TSpiffeAuthSettings> = { trustDomain, allowedSpiffeIds, allowedAudiences };
    if (trustBundleDistribution) {
      const flatBundle = flattenTrustBundle(trustBundleDistribution);
      await this.$validateTrustBundle(trustBundleDistribution);
      changes.configurationType = flatBundle.configurationType;
      changes.bundleEndpointUrl = flatBundle.bundleEndpointUrl;
      changes.bundleRefreshHintSeconds = flatBundle.bundleRefreshHintSeconds;
      changes.encryptedCaBundleJwks = flatBundle.caBundleJwks
        ? encryptor({ plainText: Buffer.from(flatBundle.caBundleJwks) }).cipherTextBlob
        : null;
      changes.encryptedBundleEndpointCaCert = flatBundle.bundleEndpointCaCert
        ? encryptor({ plainText: Buffer.from(flatBundle.bundleEndpointCaCert) }).cipherTextBlob
        : null;
    }
    spiffeAuth.update(changes, policy);

    const stored = await authMethodAdminService.runChange(
      changeOf(managed, actor, IdentityAuthMethodChange.Updated),
      ({ stores }) => stores.spiffeAuthStore.update(spiffeAuth)
    );
    return withDecryptedBundle(stored, managed.orgId, decryptor);
  }

  async get({ actor, identityId }: { actor: TActorContext; identityId: string }): Promise<TSpiffeAuthWithOrg> {
    const managed = await this.deps.authMethodAdminService.assertCanAccess({
      actor,
      identityId,
      action: OrgPermissionIdentityActions.Read
    });
    const spiffeAuth = managed.authMethods.includes(AUTH_METHOD)
      ? await this.deps.spiffeAuthStore.findByIdentityId(identityId)
      : null;
    if (!spiffeAuth) throw new RuleViolationError({ message: "The identity does not have SPIFFE Auth attached" });

    const { decryptor } = await this.deps.kmsDataKeyService.createCipherPairWithDataKey({
      type: KmsDataKey.Organization,
      orgId: managed.orgId
    });
    return withDecryptedBundle(spiffeAuth, managed.orgId, decryptor);
  }

  async revoke({ actor, identityId }: { actor: TActorContext; identityId: string }): Promise<TSpiffeAuthWithOrg> {
    const { authMethodAdminService } = this.deps;
    const managed = await authMethodAdminService.assertCanManage({
      actor,
      identityId,
      action: OrgPermissionIdentityActions.RevokeAuth,
      baseMessage: "Failed to revoke SPIFFE auth of identity with more privileged role"
    });
    if (!managed.authMethods.includes(AUTH_METHOD)) {
      throw new RuleViolationError({ message: "The identity does not have SPIFFE auth" });
    }

    const deleted = await authMethodAdminService.runChange(
      changeOf(managed, actor, IdentityAuthMethodChange.Removed),
      async ({ stores }) => {
        const row = await stores.spiffeAuthStore.deleteByIdentityId(identityId);
        if (!row) throw new RuleViolationError({ message: "The identity does not have SPIFFE auth" });
        return row;
      }
    );
    const { decryptor } = await this.deps.kmsDataKeyService.createCipherPairWithDataKey({
      type: KmsDataKey.Organization,
      orgId: managed.orgId
    });
    return withDecryptedBundle(deleted, managed.orgId, decryptor);
  }

  async refreshBundle({
    actor,
    identityId
  }: {
    actor: TActorContext;
    identityId: string;
  }): Promise<TSpiffeAuthWithOrg> {
    const managed = await this.deps.authMethodAdminService.assertCanAccess({
      actor,
      identityId,
      action: OrgPermissionIdentityActions.Edit
    });
    const spiffeAuth = managed.authMethods.includes(AUTH_METHOD)
      ? await this.deps.spiffeAuthStore.findByIdentityId(identityId)
      : null;
    if (!spiffeAuth) throw new RuleViolationError({ message: "The identity does not have SPIFFE Auth attached" });
    if (spiffeAuth.isStatic) {
      throw new RuleViolationError({
        message: "Bundle refresh is only applicable to identities with remote SPIFFE Auth configuration"
      });
    }

    await this.$resolveJwks({ spiffeAuth, orgId: managed.orgId, forceRefresh: true });

    const { decryptor } = await this.deps.kmsDataKeyService.createCipherPairWithDataKey({
      type: KmsDataKey.Organization,
      orgId: managed.orgId
    });
    // The row as read with the refresh just stored, without reading it again.
    const cachedBundleLastRefreshedAt = new Date();
    const caCert = spiffeAuth.encryptedBundleEndpointCaCert
      ? decryptor({ cipherTextBlob: spiffeAuth.encryptedBundleEndpointCaCert }).toString()
      : "";
    return {
      ...spiffeAuth.toJSON(),
      cachedBundleLastRefreshedAt,
      orgId: managed.orgId,
      trustBundleDistribution: spiffeAuth.trustBundleDistribution("", caCert, cachedBundleLastRefreshedAt)
    };
  }

  // A static bundle must parse; a remote one must pass the outbound check, fetch and parse.
  private async $validateTrustBundle(distribution: TSpiffeTrustBundleDistribution): Promise<void> {
    if (distribution.profile === SpiffeTrustBundleProfile.STATIC) {
      parseSpiffeBundleJwtAuthorities(distribution.bundle);
      return;
    }

    await this.deps.outboundUrlGuard.assertAllowed(distribution.endpointUrl);
    try {
      const bundleJwks = await this.deps.spiffeBundleClient.fetchBundle({
        endpointUrl: distribution.endpointUrl,
        caCert: distribution.caCert
      });
      parseSpiffeBundleJwtAuthorities(bundleJwks);
    } catch (error) {
      if (error instanceof RuleViolationError) throw error;
      throw new RuleViolationError({
        message:
          "Failed to fetch or validate the remote SPIFFE trust bundle. Verify the bundle endpoint URL and CA certificate are correct."
      });
    }
  }

  // The bundle a login verifies against: the static one, or the remote one from cache while fresh, else fetched and
  // cached.
  private async $resolveJwks({
    spiffeAuth,
    orgId,
    forceRefresh
  }: {
    spiffeAuth: SpiffeAuth;
    orgId: string;
    forceRefresh?: boolean;
  }): Promise<{ jwksJson: string; fromCache: boolean }> {
    const { decryptor, encryptor } = await this.deps.kmsDataKeyService.createCipherPairWithDataKey({
      type: KmsDataKey.Organization,
      orgId
    });

    if (spiffeAuth.isStatic) {
      if (!spiffeAuth.encryptedCaBundleJwks) {
        throw new RuleViolationError({ message: "Static SPIFFE auth has no CA bundle JWKS configured" });
      }
      return { jwksJson: decryptor({ cipherTextBlob: spiffeAuth.encryptedCaBundleJwks }).toString(), fromCache: false };
    }

    if (!forceRefresh && spiffeAuth.encryptedCachedBundleJwks && spiffeAuth.isCachedBundleFresh()) {
      return {
        jwksJson: decryptor({ cipherTextBlob: spiffeAuth.encryptedCachedBundleJwks }).toString(),
        fromCache: true
      };
    }

    const endpointUrl = spiffeAuth.bundleEndpointUrl;
    if (!endpointUrl) {
      throw new RuleViolationError({ message: "Remote SPIFFE auth has no bundle endpoint URL configured" });
    }
    await this.deps.outboundUrlGuard.assertAllowed(endpointUrl);

    const caCert = spiffeAuth.encryptedBundleEndpointCaCert
      ? decryptor({ cipherTextBlob: spiffeAuth.encryptedBundleEndpointCaCert }).toString()
      : undefined;

    let bundleJson: string;
    try {
      bundleJson = await this.deps.spiffeBundleClient.fetchBundle({ endpointUrl, caCert });
    } catch (error) {
      const msg = error instanceof Error ? error.message : "Unknown error";
      throw new RuleViolationError({ message: `Failed to fetch SPIFFE trust bundle from remote endpoint: ${msg}` });
    }

    parseSpiffeBundleJwtAuthorities(bundleJson);

    await this.deps.spiffeAuthStore.updateCachedBundle({
      id: spiffeAuth.id,
      encryptedCachedBundleJwks: encryptor({ plainText: Buffer.from(bundleJson) }).cipherTextBlob,
      cachedBundleLastRefreshedAt: new Date()
    });
    logger.info(`SPIFFE auth: refreshed JWKS bundle for config ${spiffeAuth.id}`);

    return { jwksJson: bundleJson, fromCache: false };
  }
}
