import { IdentityAuthMethod } from "@app/db/schemas";
import { TActorContext } from "@app/domains/lib/actor-context";
import { ReadFrom } from "@app/domains/lib/data-access";
import { AuthenticationRefusedError, EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";
import { KmsDataKey, TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import { OrgPermissionIdentityActions } from "@app/domains/platform/organizations/ce/module";

import { MissingTtlFallback, TrustedIpsSubject } from "../../models/access-token-policy";
import { IdentityAuthMethodChange } from "../../models/identity-events";
import { TlsCertAuth } from "../../models/tls-cert-auth";
import { TAccessTokenService, TAuthMethodAdminService, TIdentityLoginService, TLoginClient } from "../dependencies";
import { authMethodChange } from "../helpers/auth-method-change";
import { TTlsCertAuthService, TTlsCertAuthSettingsInput, TTlsCertAuthStore, TTlsCertAuthWithOrg } from "./dependencies";

export type TTlsCertAuthServiceDeps = {
  tlsCertAuthStore: Pick<TTlsCertAuthStore, "findByIdentityId">;
  kmsDataKeyService: Pick<TKmsDataKeyService, "createCipherPairWithDataKey">;
  accessTokenService: Pick<TAccessTokenService, "within" | "bumpRevocationVersion">;
  identityLoginService: Pick<TIdentityLoginService, "login">;
  authMethodAdminService: TAuthMethodAdminService;
};

const AUTH_METHOD = IdentityAuthMethod.TLS_CERT_AUTH;
const changeOf = authMethodChange(AUTH_METHOD);

// TLS certificate auth: a caller proves itself with a client certificate that a TLS-terminating proxy forwards in a
// header, issued by (or chaining up to) the CA configured on the identity.
export class TlsCertAuthService implements TTlsCertAuthService {
  constructor(private readonly deps: TTlsCertAuthServiceDeps) {}

  async login({
    identityId,
    clientCertificate,
    organizationSlug,
    client
  }: {
    identityId: string;
    clientCertificate: string;
    organizationSlug?: string;
    client: TLoginClient;
  }) {
    // From the primary, so a lagging replica cannot issue an unbound token after binding was turned on.
    const tlsCertAuth = await this.deps.tlsCertAuthStore.findByIdentityId(identityId, { readFrom: ReadFrom.Primary });
    if (!tlsCertAuth) {
      throw new EntityNotFoundError({
        message: "TLS Certificate auth method not found for identity, did you configure TLS Certificate auth?"
      });
    }

    const issued = await this.deps.identityLoginService.login({
      identityId,
      authMethod: AUTH_METHOD,
      organizationSlug,
      policy: tlsCertAuth.policy,
      client,
      verify: async ({ identity }) => {
        const caCertificate = await this.$decryptCaCertificate(identity.orgId, tlsCertAuth);
        const verdict = await tlsCertAuth.verifyClientCertificate(caCertificate, clientCertificate);
        if (verdict.refusal) {
          throw new AuthenticationRefusedError({
            message: verdict.refusal.message,
            details: {
              reasonCode: verdict.refusal.reasonCode,
              identityId: identity.id,
              orgId: identity.orgId,
              identityName: identity.name
            }
          });
        }
        return { cnf: tlsCertAuth.confirmationFor(verdict.certificate) };
      }
    });
    return { ...issued, tlsCertAuth: tlsCertAuth.toJSON() };
  }

  async attach({
    actor,
    identityId,
    caCertificate,
    allowedCommonNames,
    allowedSubjectAltNames,
    verifyClientCertificateChain,
    bindAccessTokenToCertificate,
    accessTokenTTL,
    accessTokenMaxTTL,
    accessTokenNumUsesLimit,
    accessTokenTrustedIps
  }: TTlsCertAuthSettingsInput & { actor: TActorContext; identityId: string }): Promise<TTlsCertAuthWithOrg> {
    const { authMethodAdminService } = this.deps;
    const managed = await authMethodAdminService.assertCanManage({
      actor,
      identityId,
      action: OrgPermissionIdentityActions.EditAuth,
      baseMessage: "Failed to add TLS Certificate auth to identity with more privileged role"
    });
    if (managed.authMethods.includes(AUTH_METHOD)) {
      throw new RuleViolationError({ message: "Failed to add TLS Certificate Auth to already configured identity" });
    }

    const policy = await authMethodAdminService.validatePolicy({
      orgId: managed.orgId,
      trustedIps: accessTokenTrustedIps,
      trustedIpsSubject: TrustedIpsSubject.AccessToken,
      policy: { accessTokenTTL, accessTokenMaxTTL, accessTokenNumUsesLimit }
    });
    TlsCertAuth.assertCaCertificateUsable(caCertificate);

    const { encryptor } = await this.deps.kmsDataKeyService.createCipherPairWithDataKey({
      type: KmsDataKey.Organization,
      orgId: managed.orgId
    });
    const tlsCertAuth = TlsCertAuth.create({
      identityId,
      policy,
      encryptedCaCertificate: encryptor({ plainText: Buffer.from(caCertificate) }).cipherTextBlob,
      allowedCommonNames: allowedCommonNames ?? null,
      allowedSubjectAltNames: allowedSubjectAltNames ?? null,
      verifyClientCertificateChain: verifyClientCertificateChain ?? false,
      bindAccessTokenToCertificate: bindAccessTokenToCertificate ?? false
    });

    const stored = await authMethodAdminService.runChange(
      changeOf(managed, actor, IdentityAuthMethodChange.Added),
      ({ stores }) => stores.tlsCertAuthStore.insert(tlsCertAuth)
    );
    return { ...stored.toJSON(), orgId: managed.orgId };
  }

  async update({
    actor,
    identityId,
    caCertificate,
    allowedCommonNames,
    allowedSubjectAltNames,
    verifyClientCertificateChain,
    bindAccessTokenToCertificate,
    accessTokenTTL,
    accessTokenMaxTTL,
    accessTokenNumUsesLimit,
    accessTokenTrustedIps
  }: Partial<TTlsCertAuthSettingsInput> & { actor: TActorContext; identityId: string }): Promise<TTlsCertAuthWithOrg> {
    const { authMethodAdminService, accessTokenService } = this.deps;
    const managed = await authMethodAdminService.assertCanManage({
      actor,
      identityId,
      action: OrgPermissionIdentityActions.EditAuth,
      baseMessage: "Failed to update TLS Certificate auth of identity with more privileged role"
    });
    const tlsCertAuth = managed.authMethods.includes(AUTH_METHOD)
      ? await this.deps.tlsCertAuthStore.findByIdentityId(identityId)
      : null;
    if (!tlsCertAuth)
      throw new EntityNotFoundError({ message: "The identity does not have TLS Certificate Auth attached" });

    const policy = await authMethodAdminService.validatePolicy({
      orgId: managed.orgId,
      trustedIps: accessTokenTrustedIps,
      trustedIpsSubject: TrustedIpsSubject.AccessToken,
      policy: { accessTokenTTL, accessTokenMaxTTL, accessTokenNumUsesLimit },
      existing: { policy: tlsCertAuth.policy, missingTtlFallback: MissingTtlFallback.ExistingTtl }
    });

    const { encryptor, decryptor } = await this.deps.kmsDataKeyService.createCipherPairWithDataKey({
      type: KmsDataKey.Organization,
      orgId: managed.orgId
    });
    if (caCertificate) {
      // Only a different CA is checked, so re-saving a config whose CA has since expired still works.
      const storedCaCertificate = decryptor({ cipherTextBlob: tlsCertAuth.encryptedCaCertificate }).toString();
      if (!TlsCertAuth.isSameCaCertificate(caCertificate, storedCaCertificate)) {
        TlsCertAuth.assertCaCertificateUsable(caCertificate);
      }
    }

    const turnsBindingOn = tlsCertAuth.update(
      {
        encryptedCaCertificate: caCertificate
          ? encryptor({ plainText: Buffer.from(caCertificate) }).cipherTextBlob
          : undefined,
        allowedCommonNames,
        allowedSubjectAltNames,
        verifyClientCertificateChain,
        bindAccessTokenToCertificate
      },
      policy
    );

    const stored = await authMethodAdminService.runChange(
      changeOf(managed, actor, IdentityAuthMethodChange.Updated),
      async ({ stores, tx }) => {
        const row = await stores.tlsCertAuthStore.update(tlsCertAuth);
        if (turnsBindingOn) {
          await accessTokenService.within(tx).insertAuthMethodRevocation({ identityId, authMethod: AUTH_METHOD });
        }
        return row;
      }
    );
    if (turnsBindingOn) await accessTokenService.bumpRevocationVersion(identityId);
    return { ...stored.toJSON(), orgId: managed.orgId };
  }

  async get({
    actor,
    identityId
  }: {
    actor: TActorContext;
    identityId: string;
  }): Promise<TTlsCertAuthWithOrg & { caCertificate: string }> {
    const managed = await this.deps.authMethodAdminService.assertCanAccess({
      actor,
      identityId,
      action: OrgPermissionIdentityActions.Read
    });
    const tlsCertAuth = managed.authMethods.includes(AUTH_METHOD)
      ? await this.deps.tlsCertAuthStore.findByIdentityId(identityId)
      : null;
    if (!tlsCertAuth)
      throw new RuleViolationError({ message: "The identity does not have TLS Certificate Auth attached" });

    const caCertificate = await this.$decryptCaCertificate(managed.orgId, tlsCertAuth);
    return { ...tlsCertAuth.toJSON(), caCertificate, orgId: managed.orgId };
  }

  async revoke({ actor, identityId }: { actor: TActorContext; identityId: string }): Promise<TTlsCertAuthWithOrg> {
    const { authMethodAdminService } = this.deps;
    const managed = await authMethodAdminService.assertCanManage({
      actor,
      identityId,
      action: OrgPermissionIdentityActions.RevokeAuth,
      baseMessage: "Failed to revoke TLS Certificate auth of identity with more privileged role"
    });
    if (!managed.authMethods.includes(AUTH_METHOD)) {
      throw new RuleViolationError({ message: "The identity does not have TLS Certificate auth" });
    }

    const deleted = await authMethodAdminService.runChange(
      changeOf(managed, actor, IdentityAuthMethodChange.Removed),
      async ({ stores }) => {
        const row = await stores.tlsCertAuthStore.deleteByIdentityId(identityId);
        if (!row) throw new RuleViolationError({ message: "The identity does not have TLS Certificate auth" });
        return row;
      }
    );
    return { ...deleted.toJSON(), orgId: managed.orgId };
  }

  private async $decryptCaCertificate(orgId: string, tlsCertAuth: TlsCertAuth): Promise<string> {
    const { decryptor } = await this.deps.kmsDataKeyService.createCipherPairWithDataKey({
      type: KmsDataKey.Organization,
      orgId
    });
    return decryptor({ cipherTextBlob: tlsCertAuth.encryptedCaCertificate }).toString();
  }
}
