import jwt from "jsonwebtoken";

import { IdentityAuthMethod } from "@app/db/schemas";
import { TActorContext } from "@app/domains/lib/actor-context";
import {
  AuthenticationRefusedError,
  EntityNotFoundError,
  PermissionDeniedError,
  RuleViolationError
} from "@app/domains/lib/errors";
import { KmsDataKey, TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import { OrgPermissionIdentityActions } from "@app/domains/platform/organizations/ce/module";
import { crypto } from "@app/lib/crypto";
import { logger, sanitizeUrlForLog } from "@app/lib/logger";

import { MissingTtlFallback, TrustedIpsSubject } from "../../models/access-token-policy";
import { Identity } from "../../models/identity";
import { IdentityAuthMethodChange } from "../../models/identity-events";
import { JwtAuth, JwtConfigurationType, TJwtAuthRecord, TJwtTokenClaims } from "../../models/jwt-auth";
import {
  TAuthMethodAdminService,
  TIdentityLoginService,
  TJwksClient,
  TLoginClient,
  TOutboundUrlGuard
} from "../dependencies";
import { authMethodChange } from "../helpers/auth-method-change";
import { TJwtAuthService, TJwtAuthSettingsInput, TJwtAuthStore, TJwtAuthWithOrg } from "./dependencies";

export type TJwtAuthServiceDeps = {
  jwtAuthStore: Pick<TJwtAuthStore, "findByIdentityId">;
  jwksClient: TJwksClient;
  outboundUrlGuard: TOutboundUrlGuard;
  kmsDataKeyService: Pick<TKmsDataKeyService, "createCipherPairWithDataKey">;
  identityLoginService: Pick<TIdentityLoginService, "login">;
  authMethodAdminService: TAuthMethodAdminService;
};

const AUTH_METHOD = IdentityAuthMethod.JWT_AUTH;
const changeOf = authMethodChange(AUTH_METHOD);

const refusal = (identity: Identity, message: string, reasonCode: string) =>
  new AuthenticationRefusedError({
    message,
    details: { reasonCode, identityId: identity.id, orgId: identity.orgId, identityName: identity.name }
  });

// JWT Auth: a caller presents a JWT signed by a key from a JWKS endpoint or from the public keys configured.
export class JwtAuthService implements TJwtAuthService {
  constructor(private readonly deps: TJwtAuthServiceDeps) {}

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
    const jwtAuth = await this.deps.jwtAuthStore.findByIdentityId(identityId);
    if (!jwtAuth) {
      throw new EntityNotFoundError({ message: "JWT auth method not found for identity, did you configure JWT auth?" });
    }

    const issued = await this.deps.identityLoginService.login({
      identityId,
      authMethod: AUTH_METHOD,
      organizationSlug,
      policy: jwtAuth.policy,
      client,
      verify: async ({ identity }) => {
        const tokenData = await this.$verifySignature(jwtAuth, jwtValue, identity);
        const refused = jwtAuth.findClaimsRefusal(tokenData);
        if (refused?.forbidden) throw new PermissionDeniedError({ message: refused.message });
        if (refused) throw refusal(identity, refused.message, refused.reasonCode);
        return {};
      }
    });
    return { ...issued, jwtAuth: jwtAuth.toJSON() };
  }

  async attach({
    actor,
    identityId,
    configurationType,
    jwksUrl,
    jwksCaCert,
    publicKeys,
    boundIssuer,
    boundAudiences,
    boundClaims,
    boundSubject,
    accessTokenTTL,
    accessTokenMaxTTL,
    accessTokenNumUsesLimit,
    accessTokenTrustedIps
  }: TJwtAuthSettingsInput & { actor: TActorContext; identityId: string }): Promise<TJwtAuthWithOrg> {
    const { authMethodAdminService } = this.deps;
    const managed = await authMethodAdminService.assertCanManage({
      actor,
      identityId,
      action: OrgPermissionIdentityActions.EditAuth,
      baseMessage: "Failed to add jwt auth to identity with more privileged role"
    });
    if (managed.authMethods.includes(AUTH_METHOD)) {
      throw new RuleViolationError({ message: "Failed to add JWT Auth to already configured identity" });
    }

    const policy = await authMethodAdminService.validatePolicy({
      orgId: managed.orgId,
      trustedIps: accessTokenTrustedIps,
      trustedIpsSubject: TrustedIpsSubject.AccessToken,
      policy: { accessTokenTTL, accessTokenMaxTTL, accessTokenNumUsesLimit }
    });
    if (configurationType === JwtConfigurationType.JWKS && jwksUrl) {
      await this.deps.outboundUrlGuard.assertAllowed(jwksUrl);
    }

    const { encryptor } = await this.deps.kmsDataKeyService.createCipherPairWithDataKey({
      type: KmsDataKey.Organization,
      orgId: actor.org.id
    });
    const jwtAuth = JwtAuth.create({
      identityId,
      policy,
      configurationType,
      jwksUrl,
      encryptedJwksCaCert: encryptor({ plainText: Buffer.from(jwksCaCert) }).cipherTextBlob,
      encryptedPublicKeys: encryptor({ plainText: Buffer.from(publicKeys.join(",")) }).cipherTextBlob,
      boundIssuer,
      boundAudiences,
      boundClaims,
      boundSubject
    });

    const stored = await authMethodAdminService.runChange(
      changeOf(managed, actor, IdentityAuthMethodChange.Added),
      ({ stores }) => stores.jwtAuthStore.insert(jwtAuth)
    );
    return { ...stored.toJSON(), orgId: managed.orgId, jwksCaCert, publicKeys };
  }

  async update({
    actor,
    identityId,
    configurationType,
    jwksUrl,
    jwksCaCert,
    publicKeys,
    boundIssuer,
    boundAudiences,
    boundClaims,
    boundSubject,
    accessTokenTTL,
    accessTokenMaxTTL,
    accessTokenNumUsesLimit,
    accessTokenTrustedIps
  }: Partial<TJwtAuthSettingsInput> & { actor: TActorContext; identityId: string }): Promise<TJwtAuthWithOrg> {
    const { authMethodAdminService } = this.deps;
    const managed = await authMethodAdminService.assertCanManage({
      actor,
      identityId,
      action: OrgPermissionIdentityActions.EditAuth,
      baseMessage: "Failed to update jwt auth of identity with more privileged role"
    });
    const jwtAuth = managed.authMethods.includes(AUTH_METHOD)
      ? await this.deps.jwtAuthStore.findByIdentityId(identityId)
      : null;
    if (!jwtAuth) throw new RuleViolationError({ message: "Failed to update JWT Auth" });

    const policy = await authMethodAdminService.validatePolicy({
      orgId: managed.orgId,
      trustedIps: accessTokenTrustedIps,
      trustedIpsSubject: TrustedIpsSubject.AccessToken,
      policy: { accessTokenTTL, accessTokenMaxTTL, accessTokenNumUsesLimit },
      existing: { policy: jwtAuth.policy, missingTtlFallback: MissingTtlFallback.ExistingMaxTtl }
    });
    if (jwksUrl) await this.deps.outboundUrlGuard.assertAllowed(jwksUrl);

    const { encryptor, decryptor } = await this.deps.kmsDataKeyService.createCipherPairWithDataKey({
      type: KmsDataKey.Organization,
      orgId: actor.org.id
    });
    jwtAuth.update(
      {
        configurationType,
        jwksUrl,
        boundIssuer,
        boundAudiences,
        boundClaims,
        boundSubject,
        encryptedJwksCaCert:
          jwksCaCert !== undefined ? encryptor({ plainText: Buffer.from(jwksCaCert) }).cipherTextBlob : undefined,
        encryptedPublicKeys: publicKeys
          ? encryptor({ plainText: Buffer.from(publicKeys.join(",")) }).cipherTextBlob
          : undefined
      },
      policy
    );

    const stored = await authMethodAdminService.runChange(
      changeOf(managed, actor, IdentityAuthMethodChange.Updated),
      ({ stores }) => stores.jwtAuthStore.update(jwtAuth)
    );
    return {
      ...stored.toJSON(),
      orgId: managed.orgId,
      jwksCaCert: decryptor({ cipherTextBlob: stored.encryptedJwksCaCert }).toString(),
      publicKeys: decryptor({ cipherTextBlob: stored.encryptedPublicKeys }).toString().split(",")
    };
  }

  async get({ actor, identityId }: { actor: TActorContext; identityId: string }): Promise<TJwtAuthWithOrg> {
    const managed = await this.deps.authMethodAdminService.assertCanAccess({
      actor,
      identityId,
      action: OrgPermissionIdentityActions.Read
    });
    const jwtAuth = managed.authMethods.includes(AUTH_METHOD)
      ? await this.deps.jwtAuthStore.findByIdentityId(identityId)
      : null;
    if (!jwtAuth) throw new RuleViolationError({ message: "The identity does not have JWT Auth attached" });

    const { decryptor } = await this.deps.kmsDataKeyService.createCipherPairWithDataKey({
      type: KmsDataKey.Organization,
      orgId: actor.org.id
    });
    return {
      ...jwtAuth.toJSON(),
      orgId: managed.orgId,
      jwksCaCert: decryptor({ cipherTextBlob: jwtAuth.encryptedJwksCaCert }).toString(),
      publicKeys: decryptor({ cipherTextBlob: jwtAuth.encryptedPublicKeys }).toString().split(",")
    };
  }

  async revoke({
    actor,
    identityId
  }: {
    actor: TActorContext;
    identityId: string;
  }): Promise<TJwtAuthRecord & { orgId: string }> {
    const { authMethodAdminService } = this.deps;
    const managed = await authMethodAdminService.assertCanManage({
      actor,
      identityId,
      action: OrgPermissionIdentityActions.RevokeAuth,
      baseMessage: "Failed to revoke jwt auth of identity with more privileged role"
    });
    if (!managed.authMethods.includes(AUTH_METHOD)) {
      throw new RuleViolationError({ message: "The identity does not have JWT auth" });
    }

    const deleted = await authMethodAdminService.runChange(
      changeOf(managed, actor, IdentityAuthMethodChange.Removed),
      async ({ stores }) => {
        const row = await stores.jwtAuthStore.deleteByIdentityId(identityId);
        if (!row) throw new RuleViolationError({ message: "The identity does not have JWT auth" });
        return row;
      }
    );
    return { ...deleted.toJSON(), orgId: managed.orgId };
  }

  // The token's claims once its signature checks out against the configured keys.
  private async $verifySignature(jwtAuth: JwtAuth, jwtValue: string, identity: Identity): Promise<TJwtTokenClaims> {
    const { decryptor } = await this.deps.kmsDataKeyService.createCipherPairWithDataKey({
      type: KmsDataKey.Organization,
      orgId: identity.orgId
    });

    const decodedToken = crypto.jwt().decode(jwtValue, { complete: true });
    if (!decodedToken) throw refusal(identity, "Invalid JWT", "invalid_jwt");

    if (jwtAuth.isJwks) {
      const caCert = decryptor({ cipherTextBlob: jwtAuth.encryptedJwksCaCert }).toString();
      const keySet = await this.deps.jwksClient.open({ jwksUri: jwtAuth.jwksUrl, caCert: caCert || undefined });

      const { kid } = decodedToken.header as { kid: string };
      let publicKey: string;
      try {
        publicKey = await keySet.getSigningKey(kid);
      } catch (error) {
        if (error instanceof Error && error.name === "SigningKeyNotFoundError") {
          throw refusal(
            identity,
            `Access denied: Unable to verify JWT signature. The signing key '${kid}' was not found in the configured JWKS.`,
            "signing_key_not_found"
          );
        }
        // The fetch error can carry network details or the endpoint's response body, and the login route is
        // unauthenticated, so the caller gets a fixed message. The JWKS URL can carry credentials in its path or
        // query, so it is logged sanitized, and the error as name, message and code rather than an object that may
        // hold the request.
        logger.error(
          {
            errorName: error instanceof Error ? error.name : undefined,
            errorMessage: error instanceof Error ? error.message : String(error),
            errorCode: (error as NodeJS.ErrnoException)?.code,
            identityId: identity.id,
            jwksUrl: sanitizeUrlForLog(jwtAuth.jwksUrl),
            kid
          },
          `JWT auth signing key retrieval failed [identityId=${identity.id}] [kid=${kid}]`
        );
        throw refusal(
          identity,
          "Access denied: Failed to retrieve the signing key from the configured JWKS endpoint.",
          "signing_key_retrieval_failed"
        );
      }

      try {
        return crypto.jwt().verify(jwtValue, publicKey) as TJwtTokenClaims;
      } catch (error) {
        if (error instanceof jwt.JsonWebTokenError) {
          throw refusal(identity, `Access denied: ${error.message}`, "jwt_verification_failed");
        }
        throw error;
      }
    }

    const publicKeys = decryptor({ cipherTextBlob: jwtAuth.encryptedPublicKeys }).toString().split(",");
    const errors: string[] = [];
    let tokenData: TJwtTokenClaims | undefined;
    // Every key is tried, as legacy did: the last one that verifies supplies the claims.
    for (const publicKey of publicKeys) {
      try {
        tokenData = crypto.jwt().verify(jwtValue, publicKey) as TJwtTokenClaims;
      } catch (error) {
        if (error instanceof jwt.JsonWebTokenError) errors.push(error.message);
      }
    }
    if (!tokenData) {
      throw refusal(
        identity,
        `Access denied: JWT verification failed with all keys. Errors - ${errors.join("; ")}`,
        "jwt_verification_failed"
      );
    }
    return tokenData;
  }
}
