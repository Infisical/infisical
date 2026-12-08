import jwt from "jsonwebtoken";

import { IdentityAuthMethod } from "@app/db/schemas";
import { TActorContext } from "@app/domains/lib/actor-context";
import { ReadFrom } from "@app/domains/lib/data-access";
import { EntityNotFoundError, PermissionDeniedError, RuleViolationError } from "@app/domains/lib/errors";
import { KmsDataKey, TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import { OrgPermissionIdentityActions } from "@app/domains/platform/organizations/ce/module";
import { crypto } from "@app/lib/crypto";
import { logger } from "@app/lib/logger";

import { MissingTtlFallback, TrustedIpsSubject } from "../../models/access-token-policy";
import { Identity } from "../../models/identity";
import { IdentityAuthMethodChange } from "../../models/identity-events";
import { OidcAuth, TOidcAuthRecord, TOidcTokenClaims } from "../../models/oidc-auth";
import {
  AuthTemplateMethod,
  TAuthMethodAdminService,
  TAuthTemplateLinks,
  TIdentityLoginService,
  TJwksClient,
  TLinkedAuthTemplate,
  TLoginClient,
  TLoginOrg,
  TOutboundUrlGuard
} from "../dependencies";
import { authMethodChange } from "../helpers/auth-method-change";
import {
  TOidcAuthService,
  TOidcAuthSettingsInput,
  TOidcAuthStore,
  TOidcAuthUpdateInput,
  TOidcAuthWithOrg,
  TOidcDiscoveryClient
} from "./dependencies";

export type TOidcAuthServiceDeps = {
  oidcAuthStore: Pick<TOidcAuthStore, "findByIdentityId">;
  oidcDiscoveryClient: TOidcDiscoveryClient;
  jwksClient: TJwksClient;
  outboundUrlGuard: TOutboundUrlGuard;
  authTemplateLinks: TAuthTemplateLinks;
  kmsDataKeyService: Pick<TKmsDataKeyService, "createCipherPairWithDataKey">;
  identityLoginService: Pick<TIdentityLoginService, "login">;
  authMethodAdminService: TAuthMethodAdminService;
};

const AUTH_METHOD = IdentityAuthMethod.OIDC_AUTH;
const changeOf = authMethodChange(AUTH_METHOD);

// Tokens without a kid are tried against every key, so a provider with more keys than this must send one.
const MAX_KEYS_TO_TRY = 10;

type TOidcTemplateFields = { oidcDiscoveryUrl: string; boundIssuer: string; boundAudiences?: string; caCert?: string };

const errorMessageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

// OIDC Auth: a caller presents an ID token from the configured provider, verified against the provider's JWKS.
export class OidcAuthService implements TOidcAuthService {
  constructor(private readonly deps: TOidcAuthServiceDeps) {}

  async login({
    identityId,
    jwt: oidcJwt,
    organizationSlug,
    client
  }: {
    identityId: string;
    jwt: string;
    organizationSlug?: string;
    client: TLoginClient;
  }) {
    const oidcAuth = await this.deps.oidcAuthStore.findByIdentityId(identityId);
    if (!oidcAuth) {
      throw new EntityNotFoundError({
        message: "OIDC auth method not found for identity, did you configure OIDC auth?"
      });
    }

    let oidcTokenData: TOidcTokenClaims = {};
    const issued = await this.deps.identityLoginService.login({
      identityId,
      authMethod: AUTH_METHOD,
      organizationSlug,
      policy: oidcAuth.policy,
      client,
      verify: async ({ identity, org }) => {
        oidcTokenData = await this.$verifyToken({ oidcAuth, oidcJwt, identity, org, client });
        if (!oidcTokenData)
          throw identity.loginRefusal({
            message: "Access denied: Failed to verify JWT token",
            reasonCode: "jwt_verification_failed"
          });
        const refused = oidcAuth.findClaimsRefusal(oidcTokenData);
        if (refused?.forbidden) throw new PermissionDeniedError({ message: refused.message });
        if (refused) throw identity.loginRefusal(refused);

        const mapped = oidcAuth.mapClaimMetadata(oidcTokenData);
        if ("refusal" in mapped) throw identity.loginRefusal(mapped.refusal);
        return { identityAuth: { oidc: { claims: mapped.claims } } };
      }
    });
    return { ...issued, oidcAuth: oidcAuth.toJSON(), oidcTokenData };
  }

  async attach({
    actor,
    identityId,
    templateId,
    boundClaims,
    claimMetadataMapping,
    boundSubject,
    accessTokenTTL,
    accessTokenMaxTTL,
    accessTokenNumUsesLimit,
    accessTokenTrustedIps,
    ...managedSettings
  }: TOidcAuthSettingsInput & { actor: TActorContext; identityId: string }): Promise<TOidcAuthWithOrg> {
    const { authMethodAdminService } = this.deps;
    let { oidcDiscoveryUrl, caCert, boundIssuer, boundAudiences } = managedSettings;
    const managed = await authMethodAdminService.assertCanManage({
      actor,
      identityId,
      action: OrgPermissionIdentityActions.EditAuth,
      baseMessage: "Failed to add oidc auth to identity with more privileged role"
    });
    if (managed.authMethods.includes(AUTH_METHOD)) {
      throw new RuleViolationError({ message: "Failed to add OIDC Auth to already configured identity" });
    }
    // Legacy checks the TTLs before the template and the trusted IPs after it.
    const policyInput = { accessTokenTTL, accessTokenMaxTTL, accessTokenNumUsesLimit };
    await authMethodAdminService.validatePolicy({
      orgId: managed.orgId,
      trustedIpsSubject: TrustedIpsSubject.AccessToken,
      policy: policyInput
    });

    let template: TLinkedAuthTemplate | undefined;
    if (templateId) {
      template = await this.$resolveTemplate(actor, managed.orgId, templateId);
      const fields = template.fields as TOidcTemplateFields;
      oidcDiscoveryUrl = fields.oidcDiscoveryUrl;
      boundIssuer = fields.boundIssuer;
      boundAudiences = fields.boundAudiences ?? "";
      caCert = fields.caCert || "";
      OidcAuth.assertTemplateBinding({ boundSubject, boundClaims });
    }

    if (!oidcDiscoveryUrl || !boundIssuer) {
      throw new RuleViolationError({
        message: "OIDC discovery URL and issuer are required when not using an auth template."
      });
    }
    const resolvedCaCert = caCert ?? "";

    const policy = await authMethodAdminService.validatePolicy({
      orgId: managed.orgId,
      trustedIps: accessTokenTrustedIps,
      trustedIpsSubject: TrustedIpsSubject.AccessToken,
      policy: policyInput
    });
    await this.deps.outboundUrlGuard.assertAllowed(oidcDiscoveryUrl);

    const { encryptor } = await this.deps.kmsDataKeyService.createCipherPairWithDataKey({
      type: KmsDataKey.Organization,
      orgId: managed.orgId
    });
    const oidcAuth = OidcAuth.create({
      identityId,
      policy,
      templateId: template?.id ?? null,
      oidcDiscoveryUrl,
      encryptedCaCertificate: encryptor({ plainText: Buffer.from(resolvedCaCert) }).cipherTextBlob,
      boundIssuer,
      boundAudiences: boundAudiences ?? "",
      boundClaims,
      claimMetadataMapping,
      boundSubject
    });

    const stored = await authMethodAdminService.runChange(
      changeOf(managed, actor, IdentityAuthMethodChange.Added),
      async ({ stores, tx }) => {
        if (template) await this.deps.authTemplateLinks.within(tx).assertUnchangedForLink(template);
        return stores.oidcAuthStore.insert(oidcAuth);
      }
    );
    return { ...stored.toJSON(), orgId: managed.orgId, caCert: resolvedCaCert, templateName: template?.name };
  }

  async update({
    actor,
    identityId,
    templateId,
    boundClaims,
    claimMetadataMapping,
    boundSubject,
    accessTokenTTL,
    accessTokenMaxTTL,
    accessTokenNumUsesLimit,
    accessTokenTrustedIps,
    ...managedSettings
  }: TOidcAuthUpdateInput & { actor: TActorContext; identityId: string }): Promise<TOidcAuthWithOrg> {
    const { authMethodAdminService } = this.deps;
    let { oidcDiscoveryUrl, caCert, boundIssuer, boundAudiences } = managedSettings;
    const managed = await authMethodAdminService.assertCanManage({
      actor,
      identityId,
      action: OrgPermissionIdentityActions.EditAuth,
      baseMessage: "Failed to update oidc auth of identity with more privileged role"
    });
    const oidcAuth = managed.authMethods.includes(AUTH_METHOD)
      ? await this.deps.oidcAuthStore.findByIdentityId(identityId, { readFrom: ReadFrom.Primary })
      : null;
    if (!oidcAuth) throw new RuleViolationError({ message: "Failed to update OIDC Auth" });

    const policyInput = { accessTokenTTL, accessTokenMaxTTL, accessTokenNumUsesLimit };
    const existing = () => ({ policy: oidcAuth.policy, missingTtlFallback: MissingTtlFallback.ExistingMaxTtl });
    // Legacy checks the TTLs before the template and the trusted IPs after it.
    await authMethodAdminService.validatePolicy({
      orgId: managed.orgId,
      trustedIpsSubject: TrustedIpsSubject.AccessToken,
      policy: policyInput,
      existing: existing()
    });

    let template: TLinkedAuthTemplate | undefined;
    // The UI sends the current templateId on every save of a linked identity, so only a change of link needs the
    // attach template permission; resending it stays editable with EditAuth alone.
    if (templateId && templateId !== oidcAuth.templateId) {
      template = await this.$resolveTemplate(actor, managed.orgId, templateId);
      const fields = template.fields as TOidcTemplateFields;
      oidcDiscoveryUrl = fields.oidcDiscoveryUrl;
      boundIssuer = fields.boundIssuer;
      boundAudiences = fields.boundAudiences ?? "";
      caCert = fields.caCert ?? "";
    } else if (templateId === undefined && oidcAuth.templateId) {
      const hasTemplateManagedFieldChanges =
        oidcDiscoveryUrl !== undefined ||
        boundIssuer !== undefined ||
        boundAudiences !== undefined ||
        caCert !== undefined;
      if (hasTemplateManagedFieldChanges) {
        throw new RuleViolationError({
          message:
            "This identity's OIDC identity provider settings are managed by an auth template. Update the template to change them, or unlink the template by setting templateId to null."
        });
      }
    }

    // Linking a template onto an identity without bindings, or clearing a linked identity's bindings, is refused too:
    // the template supplies no binding of its own.
    const templateIdAfterUpdate = templateId === undefined ? oidcAuth.templateId : templateId;
    if (templateIdAfterUpdate) {
      OidcAuth.assertTemplateBinding({
        boundSubject: boundSubject !== undefined ? boundSubject : oidcAuth.boundSubject,
        boundClaims: boundClaims !== undefined ? boundClaims : oidcAuth.boundClaims
      });
    }

    const policy = await authMethodAdminService.validatePolicy({
      orgId: managed.orgId,
      trustedIps: accessTokenTrustedIps,
      trustedIpsSubject: TrustedIpsSubject.AccessToken,
      policy: policyInput,
      existing: existing()
    });
    if (oidcDiscoveryUrl) await this.deps.outboundUrlGuard.assertAllowed(oidcDiscoveryUrl);

    const { encryptor, decryptor } = await this.deps.kmsDataKeyService.createCipherPairWithDataKey({
      type: KmsDataKey.Organization,
      orgId: managed.orgId
    });
    oidcAuth.update(
      {
        oidcDiscoveryUrl,
        boundIssuer,
        boundAudiences,
        boundClaims,
        claimMetadataMapping,
        boundSubject,
        templateId,
        encryptedCaCertificate:
          caCert !== undefined ? encryptor({ plainText: Buffer.from(caCert) }).cipherTextBlob : undefined
      },
      policy
    );

    const stored = await authMethodAdminService.runChange(
      changeOf(managed, actor, IdentityAuthMethodChange.Updated),
      async ({ stores, tx }) => {
        if (template) await this.deps.authTemplateLinks.within(tx).assertUnchangedForLink(template);
        return stores.oidcAuthStore.update(oidcAuth);
      }
    );

    const storedCaCert = stored.encryptedCaCertificate
      ? decryptor({ cipherTextBlob: stored.encryptedCaCertificate }).toString()
      : "";
    // A resent or untouched link skips the template load, so its name is read for the audit log.
    let templateName: string | undefined;
    if (stored.templateId) {
      templateName =
        template?.id === stored.templateId
          ? template.name
          : await this.deps.authTemplateLinks.findName({ orgId: managed.orgId, templateId: stored.templateId });
    }
    return { ...stored.toJSON(), orgId: managed.orgId, caCert: storedCaCert, templateName };
  }

  async get({ actor, identityId }: { actor: TActorContext; identityId: string }): Promise<TOidcAuthWithOrg> {
    const managed = await this.deps.authMethodAdminService.assertCanAccess({
      actor,
      identityId,
      action: OrgPermissionIdentityActions.Read
    });
    const oidcAuth = managed.authMethods.includes(AUTH_METHOD)
      ? await this.deps.oidcAuthStore.findByIdentityId(identityId)
      : null;
    if (!oidcAuth) throw new RuleViolationError({ message: "The identity does not have OIDC Auth attached" });

    const { decryptor } = await this.deps.kmsDataKeyService.createCipherPairWithDataKey({
      type: KmsDataKey.Organization,
      orgId: managed.orgId
    });
    const caCert = oidcAuth.encryptedCaCertificate
      ? decryptor({ cipherTextBlob: oidcAuth.encryptedCaCertificate }).toString()
      : "";
    return { ...oidcAuth.toJSON(), orgId: managed.orgId, caCert };
  }

  async revoke({
    actor,
    identityId
  }: {
    actor: TActorContext;
    identityId: string;
  }): Promise<TOidcAuthRecord & { orgId: string }> {
    const { authMethodAdminService } = this.deps;
    const managed = await authMethodAdminService.assertCanManage({
      actor,
      identityId,
      action: OrgPermissionIdentityActions.RevokeAuth,
      baseMessage: "Failed to revoke oidc auth of identity with more privileged role",
      notFoundMessage: "Failed to find identity"
    });
    if (!managed.authMethods.includes(AUTH_METHOD)) {
      throw new RuleViolationError({ message: "The identity does not have OIDC auth" });
    }

    const deleted = await authMethodAdminService.runChange(
      changeOf(managed, actor, IdentityAuthMethodChange.Removed),
      async ({ stores }) => {
        const row = await stores.oidcAuthStore.deleteByIdentityId(identityId);
        if (!row) throw new RuleViolationError({ message: "The identity does not have OIDC auth" });
        return row;
      }
    );
    return { ...deleted.toJSON(), orgId: managed.orgId };
  }

  private $resolveTemplate(actor: TActorContext, orgId: string, templateId: string) {
    return this.deps.authTemplateLinks.resolveForLink({
      actor,
      orgId,
      templateId,
      authMethod: AuthTemplateMethod.Oidc,
      notFoundLabel: "OIDC"
    });
  }

  // The token's claims once its signature and issuer check out against the provider's JWKS.
  private async $verifyToken({
    oidcAuth,
    oidcJwt,
    identity,
    org,
    client
  }: {
    oidcAuth: OidcAuth;
    oidcJwt: string;
    identity: Identity;
    org: TLoginOrg;
    client: TLoginClient;
  }): Promise<TOidcTokenClaims> {
    const { decryptor } = await this.deps.kmsDataKeyService.createCipherPairWithDataKey({
      type: KmsDataKey.Organization,
      orgId: identity.orgId
    });
    const caCert = oidcAuth.encryptedCaCertificate
      ? decryptor({ cipherTextBlob: oidcAuth.encryptedCaCertificate }).toString()
      : "";

    let discoveryDoc: { jwks_uri?: string };
    try {
      discoveryDoc = await this.deps.oidcDiscoveryClient.fetchDiscoveryDocument({
        discoveryUrl: oidcAuth.oidcDiscoveryUrl,
        caCert: caCert || undefined
      });
    } catch (error) {
      logger.error(
        {
          error,
          errorName: error instanceof Error ? error.name : undefined,
          errorMessage: errorMessageOf(error),
          errorCode: (error as NodeJS.ErrnoException)?.code,
          errorCause: (error as Error)?.cause,
          identityId: identity.id,
          discoveryUrl: oidcAuth.oidcDiscoveryUrl
        },
        `OIDC discovery document fetch failed [identityId=${identity.id}]`
      );
      throw identity.loginRefusal({
        message: `Access denied: Failed to fetch OIDC discovery document from ${oidcAuth.oidcDiscoveryUrl}. ${errorMessageOf(error)}`,
        reasonCode: "discovery_document_fetch_failed"
      });
    }

    const jwksUri = discoveryDoc.jwks_uri;
    if (!jwksUri) {
      throw identity.loginRefusal({
        message:
          "Access denied: OIDC discovery document does not contain a jwks_uri. The identity provider may be misconfigured.",
        reasonCode: "missing_jwks_uri"
      });
    }

    const decodedToken = crypto.jwt().decode(oidcJwt, { complete: true });
    if (!decodedToken) throw identity.loginRefusal({ message: "Invalid JWT", reasonCode: "invalid_jwt" });

    const keySet = await this.deps.jwksClient.open({ jwksUri, caCert: caCert || undefined });
    const { kid } = decodedToken.header as { kid?: string };
    const { boundIssuer } = oidcAuth;

    if (kid) {
      let publicKey: string;
      try {
        publicKey = await keySet.getSigningKey(kid);
      } catch (error) {
        logger.error(
          {
            error,
            errorName: error instanceof Error ? error.name : undefined,
            errorMessage: errorMessageOf(error),
            errorCode: (error as NodeJS.ErrnoException)?.code,
            errorCause: (error as Error)?.cause,
            identityId: identity.id,
            jwksUri,
            kid
          },
          `OIDC signing key retrieval failed [identityId=${identity.id}] [kid=${kid}]`
        );
        if (error instanceof Error && error.name === "SigningKeyNotFoundError") {
          throw identity.loginRefusal({
            message: `Access denied: Unable to verify JWT signature. The signing key '${kid}' was not found in the OIDC provider's JWKS endpoint. This may indicate an invalid token or misconfigured OIDC provider.`,
            reasonCode: "signing_key_not_found"
          });
        }
        throw identity.loginRefusal({
          message: `Access denied: Failed to retrieve signing key from OIDC provider: ${errorMessageOf(error)}`,
          reasonCode: "signing_key_retrieval_failed"
        });
      }

      try {
        return crypto.jwt().verify(oidcJwt, publicKey, { issuer: boundIssuer }) as TOidcTokenClaims;
      } catch (error) {
        logger.error(
          {
            error,
            errorName: error instanceof Error ? error.name : undefined,
            errorMessage: errorMessageOf(error),
            identityId: identity.id,
            boundIssuer,
            kid
          },
          `OIDC JWT verification failed [identityId=${identity.id}] [kid=${kid}]`
        );
        if (error instanceof jwt.JsonWebTokenError) {
          throw identity.loginRefusal({
            message: `Access denied: ${error.message}`,
            reasonCode: "jwt_verification_failed"
          });
        }
        throw error;
      }
    }

    logger.warn(
      `OIDC login without KID header [identityId=${oidcAuth.identityId}] [orgId=${org.id}] [ip=${client.ipAddress}]`
    );

    let publicKeys: string[];
    try {
      publicKeys = await keySet.getSigningKeys();
    } catch (error) {
      logger.error(
        {
          error,
          errorName: error instanceof Error ? error.name : undefined,
          errorMessage: errorMessageOf(error),
          errorCode: (error as NodeJS.ErrnoException)?.code,
          errorCause: (error as Error)?.cause,
          identityId: identity.id,
          jwksUri
        },
        `OIDC signing keys retrieval failed [identityId=${identity.id}]`
      );
      throw identity.loginRefusal({
        message: `Access denied: Failed to retrieve signing keys from OIDC provider: ${errorMessageOf(error)}`,
        reasonCode: "signing_keys_retrieval_failed"
      });
    }

    if (!publicKeys || publicKeys.length === 0) {
      throw identity.loginRefusal({
        message: "Access denied: No signing keys available from OIDC provider's JWKS endpoint.",
        reasonCode: "no_signing_keys"
      });
    }
    if (publicKeys.length > MAX_KEYS_TO_TRY) {
      throw identity.loginRefusal({
        message: `Access denied: OIDC provider has ${publicKeys.length} signing keys. Tokens must include 'kid' header when provider has more than ${MAX_KEYS_TO_TRY} keys.`,
        reasonCode: "too_many_signing_keys"
      });
    }

    let lastError: Error | null = null;
    for (const publicKey of publicKeys) {
      try {
        return crypto.jwt().verify(oidcJwt, publicKey, { issuer: boundIssuer }) as TOidcTokenClaims;
      } catch (error) {
        if (!(error instanceof jwt.JsonWebTokenError)) throw error;
        lastError = error;
      }
    }

    logger.error(
      {
        error: lastError,
        errorName: lastError?.name,
        errorMessage: lastError?.message,
        identityId: identity.id,
        boundIssuer,
        signingKeysCount: publicKeys.length
      },
      `OIDC JWT verification failed with all signing keys [identityId=${identity.id}]`
    );
    throw identity.loginRefusal({
      message: `Access denied: Unable to verify JWT signature with any available signing key. ${lastError ? lastError.message : "Invalid token"}`,
      reasonCode: "jwt_verification_failed"
    });
  }
}
