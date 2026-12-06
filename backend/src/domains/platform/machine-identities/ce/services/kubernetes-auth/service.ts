import type https from "https";

import { IdentityAuthMethod } from "@app/db/schemas";
import { TActorContext } from "@app/domains/lib/actor-context";
import { AuthenticationRefusedError, EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";
import {
  getMissingGatewayMessage,
  getRetiredGatewayMessage,
  GatewayHttpProxyActions,
  GatewayProxyProtocol,
  TGatewayAttachService,
  TGatewayConnectionService,
  TGatewayReadService,
  TGatewayRoutingService,
  TGatewayV2ConnectionDetails
} from "@app/domains/platform/gateway/ce/module";
import { KmsDataKey, TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import { PlanFeature, TLicenseService } from "@app/domains/platform/license/ce/module";
import {
  OrgPermissionGatewayActions,
  OrgPermissionGatewayPoolActions,
  OrgPermissionIdentityActions,
  OrgPermissionSubjects,
  TOrgPermissionService
} from "@app/domains/platform/organizations/ce/module";
import {
  extractK8sUsername,
  isKnownError,
  TCreateTokenReviewResponse,
  withKubernetesHostScheme
} from "@app/lib/credential-checks/kubernetes";
import { logger } from "@app/lib/logger";

import { MissingTtlFallback, TrustedIpsSubject } from "../../models/access-token-policy";
import { Identity } from "../../models/identity";
import { IdentityAuthMethodChange } from "../../models/identity-events";
import {
  isPinnedToRetiredGateway,
  KubernetesAuth,
  KubernetesTokenReviewMode,
  TKubernetesAuthRecord,
  TKubernetesConnectionFields,
  validateKubernetesConnectionFields
} from "../../models/kubernetes-auth";
import {
  AuthTemplateMethod,
  TAuthMethodAdminService,
  TAuthTemplateLinks,
  TIdentityLoginService,
  TLinkedAuthTemplate,
  TLoginClient,
  TOutboundUrlGuard
} from "../dependencies";
import { authMethodChange } from "../helpers/auth-method-change";
import {
  TKubernetesAuthService,
  TKubernetesAuthSettingsInput,
  TKubernetesAuthStore,
  TKubernetesAuthUpdateInput,
  TKubernetesAuthWithOrg,
  TKubernetesClient,
  TKubernetesProbeExecutor,
  TKubernetesProbeResponse
} from "./dependencies";

export type TKubernetesAuthServiceDeps = {
  kubernetesAuthStore: Pick<TKubernetesAuthStore, "findByIdentityId">;
  kubernetesClient: TKubernetesClient;
  outboundUrlGuard: TOutboundUrlGuard;
  authTemplateLinks: TAuthTemplateLinks;
  kmsDataKeyService: Pick<TKmsDataKeyService, "createCipherPairWithDataKey">;
  licenseService: Pick<TLicenseService, "getPlan">;
  orgPermissionService: Pick<TOrgPermissionService, "getOrgPermission">;
  gatewayConnectionService: Pick<TGatewayConnectionService, "getPlatformConnectionDetailsByGatewayId" | "withProxy">;
  gatewayReadService: Pick<TGatewayReadService, "findGatewayById" | "findPoolById">;
  gatewayRoutingService: Pick<TGatewayRoutingService, "pickHealthyGateway" | "runWithPoolFailover">;
  gatewayAttachService: Pick<TGatewayAttachService, "assertIndividualGatewayAllowed">;
  identityLoginService: Pick<TIdentityLoginService, "login">;
  authMethodAdminService: TAuthMethodAdminService;
  config: { isCloud: boolean };
};

const AUTH_METHOD = IdentityAuthMethod.KUBERNETES_AUTH;
const changeOf = authMethodChange(AUTH_METHOD);

const GATEWAY_AUTH_DEFAULT_HOST = "https://kubernetes.default.svc.cluster.local";

type TKubernetesTemplateFields = {
  kubernetesHost?: string;
  caCert?: string;
  tokenReviewerJwt?: string;
  tokenReviewMode: KubernetesTokenReviewMode;
  verifyTlsCertificate?: boolean;
  allowedAudience?: string;
};

type TGatewayRoute = {
  gatewayId?: string;
  gatewayPoolId?: string;
  targetHost?: string;
  targetPort?: number;
  caCert?: string;
  verifyTlsCertificate?: boolean;
  // The gateway reviews with its own service account over HTTP, instead of tunnelling TCP to the API server.
  reviewTokenThroughGateway: boolean;
};

const refusal = (identity: Identity, message: string, reasonCode: string, name?: string) =>
  new AuthenticationRefusedError({
    message,
    name,
    details: { reasonCode, identityId: identity.id, orgId: identity.orgId, identityName: identity.name }
  });

const toResponse = (kubernetesAuth: KubernetesAuth, orgId: string, caCert: string): TKubernetesAuthWithOrg => ({
  ...kubernetesAuth.toJSON(),
  caCert,
  tokenReviewerJwt: "",
  hasTokenReviewerJwt: Boolean(kubernetesAuth.encryptedKubernetesTokenReviewerJwt),
  orgId,
  gatewayId: kubernetesAuth.gatewayV2Id
});

// Kubernetes Auth: a workload presents its service account token, which the cluster's API server reviews, straight or
// through a gateway.
export class KubernetesAuthService implements TKubernetesAuthService {
  constructor(private readonly deps: TKubernetesAuthServiceDeps) {}

  async login({
    identityId,
    jwt: serviceAccountJwt,
    organizationSlug,
    client
  }: {
    identityId: string;
    jwt: string;
    organizationSlug?: string;
    client: TLoginClient;
  }) {
    const kubernetesAuth = await this.deps.kubernetesAuthStore.findByIdentityId(identityId);
    if (!kubernetesAuth) {
      throw new EntityNotFoundError({
        message: "Kubernetes auth method not found for identity, did you configure Kubernetes auth?"
      });
    }
    if (kubernetesAuth.isPinnedToRetiredGateway) {
      throw new RuleViolationError({ message: getRetiredGatewayMessage("This Kubernetes auth method") });
    }

    try {
      const issued = await this.deps.identityLoginService.login({
        identityId,
        authMethod: AUTH_METHOD,
        organizationSlug,
        policy: kubernetesAuth.policy,
        client,
        verify: async ({ identity }) => {
          const data = await this.$reviewToken({ kubernetesAuth, identity, serviceAccountJwt });
          if (!data) throw new RuleViolationError({ message: "Failed to review token" });

          if ("error" in data.status) {
            throw refusal(identity, data.status.error, "token_review_error", "KubernetesTokenReviewError");
          }
          if (!(data.status && data.status.authenticated)) {
            throw refusal(
              identity,
              "Kubernetes token not authenticated",
              "token_not_authenticated",
              "KubernetesTokenReviewError"
            );
          }

          const { namespace, name } = extractK8sUsername(data.status.user.username);
          const refused = kubernetesAuth.findReviewRefusal({ namespace, name, audiences: data.status.audiences });
          if (refused) throw refusal(identity, refused.message, refused.reasonCode);
          return { identityAuth: { kubernetes: { namespace, name } } };
        }
      });
      return { ...issued, kubernetesAuth: kubernetesAuth.toJSON() };
    } catch (error) {
      // Legacy passed its own 400s, 401s and 404s through, and the HTTP layer's from the shared helpers and the tunnel.
      if (isKnownError(error) || error instanceof AuthenticationRefusedError) throw error;

      logger.error({ error, identityId }, "Unexpected error during Kubernetes auth login");
      throw new RuleViolationError({
        name: "KubernetesAuthLoginError",
        message: (error as Error).message || "An unexpected error occurred during Kubernetes authentication",
        cause: error
      });
    }
  }

  async attach({
    actor,
    identityId,
    templateId,
    allowedNamespaces,
    allowedNames,
    accessTokenTTL,
    accessTokenMaxTTL,
    accessTokenNumUsesLimit,
    accessTokenTrustedIps,
    ...connection
  }: TKubernetesAuthSettingsInput & { actor: TActorContext; identityId: string }): Promise<TKubernetesAuthWithOrg> {
    const { authMethodAdminService } = this.deps;
    let { gatewayId, gatewayPoolId, kubernetesHost, caCert, verifyTlsCertificate, tokenReviewerJwt } = connection;
    // The route has no defaults for these two, so a template attach can refuse them when sent.
    let tokenReviewMode = connection.tokenReviewMode ?? KubernetesTokenReviewMode.Api;
    let allowedAudience = connection.allowedAudience ?? "";

    const managed = await authMethodAdminService.assertCanManage({
      actor,
      identityId,
      action: OrgPermissionIdentityActions.EditAuth,
      baseMessage: "Failed to add kubernetes auth to identity with more privileged role"
    });
    if (managed.authMethods.includes(AUTH_METHOD)) {
      throw new RuleViolationError({ message: "Failed to add Kubernetes Auth to already configured identity" });
    }
    // Legacy checks the TTLs before the template and the trusted IPs after it.
    const policyInput = { accessTokenTTL, accessTokenMaxTTL, accessTokenNumUsesLimit };
    await authMethodAdminService.validatePolicy({
      orgId: managed.orgId,
      trustedIpsSubject: TrustedIpsSubject.AccessToken,
      policy: policyInput
    });
    const plan = await this.deps.licenseService.getPlan(managed.orgId);

    let template: TLinkedAuthTemplate | undefined;
    if (templateId) {
      template = await this.$resolveTemplate(actor, managed.orgId, templateId);
      const fields = template.fields as TKubernetesTemplateFields;
      kubernetesHost = fields.kubernetesHost ?? null;
      caCert = fields.caCert || undefined;
      tokenReviewerJwt = fields.tokenReviewerJwt || undefined;
      tokenReviewMode = fields.tokenReviewMode;
      if (isPinnedToRetiredGateway(template)) {
        throw new RuleViolationError({ message: getRetiredGatewayMessage(`Auth template '${template.name}'`) });
      }
      gatewayId = template.gatewayV2Id ?? null;
      gatewayPoolId = template.gatewayPoolId ?? null;
      verifyTlsCertificate = fields.verifyTlsCertificate ?? Boolean(fields.caCert?.length);
      allowedAudience = fields.allowedAudience ?? "";

      await this.$validateTemplateSourcedConnection(template.name, {
        tokenReviewMode,
        kubernetesHost,
        caCert,
        verifyTlsCertificate,
        gatewayId,
        gatewayPoolId
      });
    } else if (tokenReviewMode === KubernetesTokenReviewMode.Api && !kubernetesHost) {
      throw new RuleViolationError({
        message: "When token review mode is set to API, a Kubernetes host must be provided"
      });
    }

    const policy = await authMethodAdminService.validatePolicy({
      orgId: managed.orgId,
      trustedIps: accessTokenTrustedIps,
      trustedIpsSubject: TrustedIpsSubject.AccessToken,
      policy: policyInput
    });

    if (
      caCert &&
      caCert.length > 0 &&
      verifyTlsCertificate === false &&
      tokenReviewMode === KubernetesTokenReviewMode.Api
    ) {
      throw new RuleViolationError({
        message:
          "TLS certificate verification cannot be disabled when a CA certificate is provided. Either remove the CA certificate or enable verification."
      });
    }
    const resolvedVerifyTlsCertificate = verifyTlsCertificate ?? Boolean(caCert);

    if (gatewayId) {
      if (!plan.has(PlanFeature.Gateway)) {
        throw new RuleViolationError({
          message:
            "Your current plan does not support gateway usage with identity k8s auth. Please upgrade your plan or contact Infisical Sales for assistance."
        });
      }
      const gateway = await this.deps.gatewayReadService.findGatewayById({ gatewayId, orgId: managed.orgId });
      if (!gateway) throw new EntityNotFoundError({ message: getMissingGatewayMessage(gatewayId) });

      // A template's gateway was authorized when the template was written, so the actor only needs to attach templates.
      if (!template) await this.$assertCanAttachGateway(actor, managed.orgId);
      // A template's gateway can predate the org's pool requirement, so it is checked here as well.
      await this.deps.gatewayAttachService.assertIndividualGatewayAllowed({
        orgId: managed.orgId,
        gatewayId,
        inheritedFrom: template ? `Auth template '${template.name}'` : undefined
      });

      await this.$validateThroughGateway({
        gatewayId,
        tokenReviewMode,
        kubernetesHost,
        caCert: caCert || undefined,
        verifyTlsCertificate: resolvedVerifyTlsCertificate,
        tokenReviewerJwt,
        logged: true
      });
    } else if (gatewayPoolId) {
      if (!plan.has(PlanFeature.GatewayPool)) {
        throw new RuleViolationError({
          message: "Your current plan does not support gateway pools. Please upgrade to an Enterprise plan."
        });
      }
      if (!template) await this.$assertCanAttachGatewayPool(actor, managed.orgId);
      const pool = await this.deps.gatewayReadService.findPoolById({ poolId: gatewayPoolId, orgId: managed.orgId });
      if (!pool) throw new EntityNotFoundError({ message: `Gateway pool with ID ${gatewayPoolId} not found` });

      // Connectivity is checked through one healthy member of the pool.
      const validationGateway = await this.deps.gatewayRoutingService.pickHealthyGateway(gatewayPoolId);
      await this.$validateThroughGateway({
        gatewayId: validationGateway.id,
        tokenReviewMode,
        kubernetesHost,
        caCert: caCert || undefined,
        verifyTlsCertificate: resolvedVerifyTlsCertificate,
        tokenReviewerJwt,
        logged: false
      });
    } else if (tokenReviewMode === KubernetesTokenReviewMode.Api && kubernetesHost) {
      logger.info({ kubernetesHost }, "Validating Kubernetes host connectivity for new auth method");
      await this.deps.kubernetesClient.validateHostConnectivity({
        kubernetesHost,
        caCert: caCert || undefined,
        verifyTlsCertificate: resolvedVerifyTlsCertificate
      });
      if (tokenReviewerJwt) {
        logger.info({ kubernetesHost }, "Validating token reviewer JWT permissions for new auth method");
        await this.deps.kubernetesClient.validateTokenReviewerPermissions({
          kubernetesHost,
          tokenReviewerJwt,
          caCert: caCert || undefined,
          verifyTlsCertificate: resolvedVerifyTlsCertificate
        });
      }
    }

    const { encryptor } = await this.deps.kmsDataKeyService.createCipherPairWithDataKey({
      type: KmsDataKey.Organization,
      orgId: managed.orgId
    });
    const kubernetesAuth = KubernetesAuth.create({
      identityId,
      policy,
      kubernetesHost: kubernetesHost ?? null,
      tokenReviewMode,
      allowedNamespaces,
      allowedNames,
      allowedAudience,
      gatewayV2Id: !gatewayPoolId && gatewayId ? gatewayId : null,
      gatewayPoolId: gatewayPoolId ?? null,
      templateId: template?.id ?? null,
      isTokenReviewerJwtTemplateSourced: Boolean(template && tokenReviewerJwt),
      verifyTlsCertificate: resolvedVerifyTlsCertificate,
      encryptedKubernetesTokenReviewerJwt: tokenReviewerJwt
        ? encryptor({ plainText: Buffer.from(tokenReviewerJwt) }).cipherTextBlob
        : null,
      encryptedKubernetesCaCertificate: caCert ? encryptor({ plainText: Buffer.from(caCert) }).cipherTextBlob : null
    });

    const stored = await authMethodAdminService.runChange(
      changeOf(managed, actor, IdentityAuthMethodChange.Added),
      async ({ stores, tx }) => {
        if (template) await this.deps.authTemplateLinks.within(tx).assertUnchangedForLink(template);
        return stores.kubernetesAuthStore.insert(kubernetesAuth);
      }
    );
    return toResponse(stored, managed.orgId, caCert ?? "");
  }

  async update({
    actor,
    identityId,
    templateId,
    allowedNamespaces,
    allowedNames,
    accessTokenTTL,
    accessTokenMaxTTL,
    accessTokenNumUsesLimit,
    accessTokenTrustedIps,
    ...connection
  }: TKubernetesAuthUpdateInput & { actor: TActorContext; identityId: string }): Promise<TKubernetesAuthWithOrg> {
    const { authMethodAdminService } = this.deps;
    let { kubernetesHost, caCert, verifyTlsCertificate, tokenReviewerJwt, allowedAudience, gatewayId, gatewayPoolId } =
      connection;
    let { tokenReviewMode } = connection;
    // "" (the schema trims) matches neither write of the JWT below, so the stored JWT survives it; it must read as no
    // change everywhere else too, or it would slip past the stored JWT repoint guard while the stored JWT stays live.
    if (tokenReviewerJwt === "") tokenReviewerJwt = undefined;

    const managed = await authMethodAdminService.assertCanManage({
      actor,
      identityId,
      action: OrgPermissionIdentityActions.EditAuth,
      baseMessage: "Failed to update kubernetes auth of identity with more privileged role"
    });
    const kubernetesAuth = managed.authMethods.includes(AUTH_METHOD)
      ? await this.deps.kubernetesAuthStore.findByIdentityId(identityId)
      : null;
    if (!kubernetesAuth) throw new RuleViolationError({ message: "Failed to update Kubernetes Auth" });

    const policyInput = { accessTokenTTL, accessTokenMaxTTL, accessTokenNumUsesLimit };
    const existing = () => ({ policy: kubernetesAuth.policy, missingTtlFallback: MissingTtlFallback.ExistingMaxTtl });
    // Legacy checks the TTLs before the template and the trusted IPs after it.
    await authMethodAdminService.validatePolicy({
      orgId: managed.orgId,
      trustedIpsSubject: TrustedIpsSubject.AccessToken,
      policy: policyInput,
      existing: existing()
    });

    const plan = await this.deps.licenseService.getPlan(managed.orgId);
    const { encryptor, decryptor } = await this.deps.kmsDataKeyService.createCipherPairWithDataKey({
      type: KmsDataKey.Organization,
      orgId: managed.orgId
    });
    const storedCaCert = () =>
      kubernetesAuth.encryptedKubernetesCaCertificate
        ? decryptor({ cipherTextBlob: kubernetesAuth.encryptedKubernetesCaCertificate }).toString()
        : "";

    let template: TLinkedAuthTemplate | undefined;
    // The UI sends the current templateId on every save of a linked identity, so only a change of link needs the
    // attach template permission; resending it stays editable with EditAuth alone.
    if (templateId && templateId !== kubernetesAuth.templateId) {
      template = await this.$resolveTemplate(actor, managed.orgId, templateId);
      const fields = template.fields as TKubernetesTemplateFields;
      kubernetesHost = fields.kubernetesHost ?? null;
      caCert = fields.caCert ?? "";
      tokenReviewerJwt = fields.tokenReviewerJwt || null;
      tokenReviewMode = fields.tokenReviewMode;
      // The template's gateway lives in columns, not its fields, so it can carry a foreign key and clear itself in
      // step with the columns copied onto this config.
      if (isPinnedToRetiredGateway(template)) {
        throw new RuleViolationError({ message: getRetiredGatewayMessage(`Auth template '${template.name}'`) });
      }
      gatewayId = template.gatewayV2Id ?? null;
      gatewayPoolId = template.gatewayPoolId ?? null;
      verifyTlsCertificate = fields.verifyTlsCertificate ?? Boolean(fields.caCert?.length);
      allowedAudience = fields.allowedAudience ?? "";

      await this.$validateTemplateSourcedConnection(template.name, {
        tokenReviewMode,
        kubernetesHost,
        caCert,
        verifyTlsCertificate,
        gatewayId,
        gatewayPoolId
      });
    } else if (templateId === undefined && kubernetesAuth.templateId) {
      const hasTemplateManagedFieldChanges =
        kubernetesHost !== undefined ||
        caCert !== undefined ||
        verifyTlsCertificate !== undefined ||
        tokenReviewerJwt !== undefined ||
        tokenReviewMode !== undefined ||
        allowedAudience !== undefined ||
        gatewayId !== undefined ||
        gatewayPoolId !== undefined;
      if (hasTemplateManagedFieldChanges) {
        throw new RuleViolationError({
          message:
            "This identity's Kubernetes auth connection settings are managed by an auth template. Update the template to change them, or unlink the template by setting templateId to null."
        });
      }
    }

    // The stored JWT is write only, so changing where or over what trust it is sent must resupply it; otherwise an
    // EditAuth actor could repoint the connection and have login deliver it to a server they control.
    if (!template && kubernetesAuth.encryptedKubernetesTokenReviewerJwt && tokenReviewerJwt === undefined) {
      // Compares what the write below persists: sending either gateway field rewrites both columns, and the retired
      // v1 column counts, so unlinking a v1 pinned gateway still repoints where the stored JWT is sent.
      const { storedGatewayId, gatewayPoolId: storedGatewayPoolId } = kubernetesAuth;
      const changesGateway = gatewayId !== undefined || gatewayPoolId !== undefined;
      const nextGatewayId = changesGateway ? (!gatewayPoolId && gatewayId) || null : storedGatewayId;
      const nextGatewayPoolId = changesGateway ? (gatewayPoolId ?? null) : storedGatewayPoolId;
      const repointsConnection =
        (kubernetesHost !== undefined && kubernetesHost !== kubernetesAuth.kubernetesHost) ||
        nextGatewayId !== storedGatewayId ||
        nextGatewayPoolId !== storedGatewayPoolId ||
        (verifyTlsCertificate !== undefined && verifyTlsCertificate !== kubernetesAuth.verifyTlsCertificate) ||
        (caCert !== undefined && caCert !== storedCaCert());
      if (repointsConnection) {
        throw new RuleViolationError({
          message: kubernetesAuth.isTokenReviewerJwtTemplateSourced
            ? "This identity still uses the token reviewer JWT copied from its auth template, so its Kubernetes connection settings (host, gateway, gateway pool, CA certificate, or TLS verification) cannot be changed. Supply your own tokenReviewerJwt with this change, or set tokenReviewerJwt to null to remove the stored one."
            : "Changing the Kubernetes host, gateway, gateway pool, CA certificate, or TLS verification requires supplying tokenReviewerJwt, because the stored token reviewer JWT cannot be read back. Send the reviewer JWT with this change, or set tokenReviewerJwt to null to remove the stored one."
        });
      }
    }

    const policy = await authMethodAdminService.validatePolicy({
      orgId: managed.orgId,
      trustedIps: accessTokenTrustedIps,
      trustedIpsSubject: TrustedIpsSubject.AccessToken,
      policy: policyInput,
      existing: existing()
    });

    if (gatewayId) {
      if (!plan.has(PlanFeature.Gateway)) {
        throw new RuleViolationError({
          message:
            "Your current plan does not support gateway usage with identity k8s auth. Please upgrade your plan or contact Infisical Sales for assistance."
        });
      }
      const gateway = await this.deps.gatewayReadService.findGatewayById({ gatewayId, orgId: managed.orgId });
      if (!gateway) throw new EntityNotFoundError({ message: getMissingGatewayMessage(gatewayId) });
      if (!template) await this.$assertCanAttachGateway(actor, managed.orgId);
      // A template's gateway can predate the org's pool requirement, so it is checked here as well.
      await this.deps.gatewayAttachService.assertIndividualGatewayAllowed({
        orgId: managed.orgId,
        gatewayId,
        previousGatewayId: kubernetesAuth.gatewayV2Id,
        inheritedFrom: template ? `Auth template '${template.name}'` : undefined
      });
    }

    if (gatewayPoolId) {
      if (!plan.has(PlanFeature.GatewayPool)) {
        throw new RuleViolationError({
          message: "Your current plan does not support gateway pools. Please upgrade to an Enterprise plan."
        });
      }
      if (!template) await this.$assertCanAttachGatewayPool(actor, managed.orgId);
      const pool = await this.deps.gatewayReadService.findPoolById({ poolId: gatewayPoolId, orgId: managed.orgId });
      if (!pool) throw new EntityNotFoundError({ message: `Gateway pool with ID ${gatewayPoolId} not found` });
    }

    // Only a gateway field that was sent changes the gateway; null clears it.
    const shouldUpdateGatewayId = gatewayId !== undefined || gatewayPoolId !== undefined;
    if (kubernetesAuth.isPinnedToRetiredGateway && !shouldUpdateGatewayId) {
      throw new RuleViolationError({ message: getRetiredGatewayMessage("This Kubernetes auth method") });
    }
    const gatewayV2IdValue = !gatewayPoolId && gatewayId ? gatewayId : null;
    let gatewayPoolIdValue: string | null | undefined;
    if (gatewayPoolId !== undefined) {
      gatewayPoolIdValue = gatewayPoolId;
    } else if (gatewayId !== undefined) {
      gatewayPoolIdValue = null;
    }

    const effectiveTokenReviewMode = tokenReviewMode ?? kubernetesAuth.tokenReviewMode;
    const effectiveKubernetesHost = kubernetesHost !== undefined ? kubernetesHost : kubernetesAuth.kubernetesHost;
    const effectiveGatewayPoolId = gatewayPoolId !== undefined ? gatewayPoolId : kubernetesAuth.gatewayPoolId;
    let effectiveGatewayId: string | null = null;
    if (!effectiveGatewayPoolId) {
      effectiveGatewayId = gatewayId !== undefined ? gatewayId : kubernetesAuth.gatewayV2Id;
    }
    let effectiveCaCert: string | undefined;
    if (caCert !== undefined) {
      effectiveCaCert = caCert;
    } else if (kubernetesAuth.encryptedKubernetesCaCertificate) {
      effectiveCaCert = storedCaCert();
    }

    // A non-empty CA sent without the toggle turns verification on, as clients written before the toggle expect.
    let resolvedVerifyTlsCertificate: boolean | undefined;
    if (verifyTlsCertificate !== undefined) {
      resolvedVerifyTlsCertificate = verifyTlsCertificate;
    } else if (caCert !== undefined && caCert.length > 0) {
      resolvedVerifyTlsCertificate = true;
    }
    const effectiveVerifyTlsCertificate = resolvedVerifyTlsCertificate ?? kubernetesAuth.verifyTlsCertificate;

    if (
      effectiveVerifyTlsCertificate &&
      effectiveTokenReviewMode === KubernetesTokenReviewMode.Api &&
      !effectiveCaCert
    ) {
      throw new RuleViolationError({
        message:
          "A CA certificate is required when TLS certificate verification is enabled. Either paste the Kubernetes API server's CA certificate or disable verification."
      });
    }
    if (
      effectiveVerifyTlsCertificate === false &&
      effectiveTokenReviewMode === KubernetesTokenReviewMode.Api &&
      effectiveCaCert &&
      effectiveCaCert.length > 0
    ) {
      throw new RuleViolationError({
        message:
          "TLS certificate verification cannot be disabled when a CA certificate is provided. Either remove the CA certificate or enable verification."
      });
    }

    let validationGatewayId = effectiveGatewayId;
    if (!validationGatewayId && effectiveGatewayPoolId) {
      const picked = await this.deps.gatewayRoutingService.pickHealthyGateway(effectiveGatewayPoolId);
      validationGatewayId = picked.id;
    }

    if (validationGatewayId) {
      if (effectiveTokenReviewMode === KubernetesTokenReviewMode.Gateway) {
        const executor = this.$probeExecutor(validationGatewayId);
        logger.info(
          { gatewayId: validationGatewayId, gatewayPoolId: effectiveGatewayPoolId },
          "Validating gateway connectivity to Kubernetes for auth method update"
        );
        await this.deps.kubernetesClient.validateHostConnectivity({ executor });
        await this.deps.kubernetesClient.validateTokenReviewerPermissions({ executor });
      } else if (effectiveTokenReviewMode === KubernetesTokenReviewMode.Api && effectiveKubernetesHost) {
        const executor = this.$probeExecutor(validationGatewayId, {
          kubernetesHost: effectiveKubernetesHost,
          caCert: effectiveCaCert,
          verifyTlsCertificate: effectiveVerifyTlsCertificate
        });
        logger.info(
          {
            gatewayId: validationGatewayId,
            gatewayPoolId: effectiveGatewayPoolId,
            kubernetesHost: effectiveKubernetesHost
          },
          "Validating Kubernetes connectivity through gateway for auth method update"
        );
        await this.deps.kubernetesClient.validateHostConnectivity({ executor });
        if (tokenReviewerJwt) {
          await this.deps.kubernetesClient.validateTokenReviewerPermissions({ executor, tokenReviewerJwt });
        }
      }
    } else if (effectiveTokenReviewMode === KubernetesTokenReviewMode.Api) {
      if (kubernetesHost) {
        logger.info({ kubernetesHost }, "Validating Kubernetes host connectivity for auth method update");
        await this.deps.kubernetesClient.validateHostConnectivity({
          kubernetesHost,
          caCert: effectiveCaCert,
          verifyTlsCertificate: effectiveVerifyTlsCertificate
        });
      }
      if (tokenReviewerJwt && effectiveKubernetesHost) {
        logger.info(
          { kubernetesHost: effectiveKubernetesHost },
          "Validating token reviewer JWT permissions for auth method update"
        );
        await this.deps.kubernetesClient.validateTokenReviewerPermissions({
          kubernetesHost: effectiveKubernetesHost,
          tokenReviewerJwt,
          caCert: effectiveCaCert,
          verifyTlsCertificate: effectiveVerifyTlsCertificate
        });
      }
    }

    let encryptedKubernetesCaCertificate: Buffer | null | undefined;
    if (caCert !== undefined) {
      encryptedKubernetesCaCertificate = caCert ? encryptor({ plainText: Buffer.from(caCert) }).cipherTextBlob : null;
    }
    let reviewerJwtChange: Pick<
      TKubernetesAuthRecord,
      "encryptedKubernetesTokenReviewerJwt" | "isTokenReviewerJwtTemplateSourced"
    > | null = null;
    if (tokenReviewerJwt) {
      reviewerJwtChange = {
        encryptedKubernetesTokenReviewerJwt: encryptor({ plainText: Buffer.from(tokenReviewerJwt) }).cipherTextBlob,
        isTokenReviewerJwtTemplateSourced: Boolean(template)
      };
    } else if (tokenReviewerJwt === null) {
      reviewerJwtChange = { encryptedKubernetesTokenReviewerJwt: null, isTokenReviewerJwtTemplateSourced: false };
    }

    kubernetesAuth.update(
      {
        kubernetesHost,
        tokenReviewMode,
        allowedNamespaces,
        allowedNames,
        allowedAudience,
        templateId,
        gatewayV2Id: shouldUpdateGatewayId ? gatewayV2IdValue : undefined,
        // A deliberate gateway change clears the retired v1 pin too, or isPinnedToRetiredGateway would refuse this
        // config's logins with no way to detach: a null gatewayId only clears gatewayV2Id. Configs nobody edits keep
        // their v1 value, so the retirement stays revertible for everything not already repointed.
        gatewayId: shouldUpdateGatewayId ? null : undefined,
        gatewayPoolId: gatewayPoolIdValue,
        verifyTlsCertificate: resolvedVerifyTlsCertificate,
        encryptedKubernetesCaCertificate,
        ...reviewerJwtChange
      },
      policy
    );

    const stored = await authMethodAdminService.runChange(
      changeOf(managed, actor, IdentityAuthMethodChange.Updated),
      async ({ stores, tx }) => {
        if (template) await this.deps.authTemplateLinks.within(tx).assertUnchangedForLink(template);
        return stores.kubernetesAuthStore.update(kubernetesAuth);
      }
    );

    const updatedCaCert = stored.encryptedKubernetesCaCertificate
      ? decryptor({ cipherTextBlob: stored.encryptedKubernetesCaCertificate }).toString()
      : "";
    return toResponse(stored, managed.orgId, updatedCaCert);
  }

  async get({ actor, identityId }: { actor: TActorContext; identityId: string }): Promise<TKubernetesAuthWithOrg> {
    const managed = await this.deps.authMethodAdminService.assertCanAccess({
      actor,
      identityId,
      action: OrgPermissionIdentityActions.Read
    });
    const kubernetesAuth = await this.deps.kubernetesAuthStore.findByIdentityId(identityId);
    if (!kubernetesAuth) {
      throw new EntityNotFoundError({ message: `Failed to find Kubernetes Auth for identity with ID ${identityId}` });
    }
    if (!managed.authMethods.includes(AUTH_METHOD)) {
      throw new RuleViolationError({ message: "The identity does not have Kubernetes Auth attached" });
    }

    const { decryptor } = await this.deps.kmsDataKeyService.createCipherPairWithDataKey({
      type: KmsDataKey.Organization,
      orgId: managed.orgId
    });
    const caCert = kubernetesAuth.encryptedKubernetesCaCertificate
      ? decryptor({ cipherTextBlob: kubernetesAuth.encryptedKubernetesCaCertificate }).toString()
      : "";
    return toResponse(kubernetesAuth, managed.orgId, caCert);
  }

  async revoke({
    actor,
    identityId
  }: {
    actor: TActorContext;
    identityId: string;
  }): Promise<TKubernetesAuthRecord & { orgId: string }> {
    const { authMethodAdminService } = this.deps;
    const managed = await authMethodAdminService.assertCanManage({
      actor,
      identityId,
      action: OrgPermissionIdentityActions.RevokeAuth,
      baseMessage: "Failed to revoke kubernetes auth of identity with more privileged role"
    });
    if (!managed.authMethods.includes(AUTH_METHOD)) {
      throw new RuleViolationError({ message: "The identity does not have kubernetes auth" });
    }

    const deleted = await authMethodAdminService.runChange(
      changeOf(managed, actor, IdentityAuthMethodChange.Removed),
      async ({ stores }) => {
        const row = await stores.kubernetesAuthStore.deleteByIdentityId(identityId);
        if (!row) throw new RuleViolationError({ message: "The identity does not have kubernetes auth" });
        return row;
      }
    );
    // The config's own gatewayId is the retired v1 column; the API's reports gatewayV2Id.
    return { ...deleted.toJSON(), orgId: managed.orgId, gatewayId: deleted.gatewayV2Id };
  }

  private $resolveTemplate(actor: TActorContext, orgId: string, templateId: string) {
    return this.deps.authTemplateLinks.resolveForLink({
      actor,
      orgId,
      templateId,
      authMethod: AuthTemplateMethod.Kubernetes,
      notFoundLabel: "Kubernetes"
    });
  }

  private async $assertCanAttachGateway(actor: TActorContext, orgId: string) {
    const permission = await this.deps.orgPermissionService.getOrgPermission({ actor, orgId });
    permission.assert({ action: OrgPermissionGatewayActions.AttachGateways, subject: OrgPermissionSubjects.Gateway });
  }

  private async $assertCanAttachGatewayPool(actor: TActorContext, orgId: string) {
    const permission = await this.deps.orgPermissionService.getOrgPermission({ actor, orgId });
    permission.assert({
      action: OrgPermissionGatewayPoolActions.AttachGatewayPools,
      subject: OrgPermissionSubjects.GatewayPool
    });
  }

  // A template's gateway or pool can be deleted after it was written, which clears its columns and would leave a config
  // that attaches cleanly and then fails every login.
  private async $validateTemplateSourcedConnection(templateName: string, fields: TKubernetesConnectionFields) {
    const issues = validateKubernetesConnectionFields(fields);
    if (issues.length > 0) {
      throw new RuleViolationError({
        message: `Cannot use auth template '${templateName}': ${issues[0].message}. The template's gateway or gateway pool may have been deleted; update the template's connection settings and try again.`
      });
    }
    if (
      (fields.tokenReviewMode ?? KubernetesTokenReviewMode.Api) === KubernetesTokenReviewMode.Api &&
      fields.kubernetesHost &&
      !fields.gatewayId &&
      !fields.gatewayPoolId
    ) {
      await this.deps.outboundUrlGuard.assertAllowed(withKubernetesHostScheme(fields.kubernetesHost));
    }
  }

  // The attach probes through one gateway: with its own service account in gateway mode, or tunnelled to the host.
  private async $validateThroughGateway({
    gatewayId,
    tokenReviewMode,
    kubernetesHost,
    caCert,
    verifyTlsCertificate,
    tokenReviewerJwt,
    logged
  }: {
    gatewayId: string;
    tokenReviewMode: string;
    kubernetesHost?: string | null;
    caCert?: string;
    verifyTlsCertificate: boolean;
    tokenReviewerJwt?: string;
    logged: boolean;
  }) {
    const { kubernetesClient } = this.deps;
    if (tokenReviewMode === KubernetesTokenReviewMode.Gateway) {
      const executor = this.$probeExecutor(gatewayId);
      if (logged) logger.info({ gatewayId }, "Validating gateway connectivity to Kubernetes");
      await kubernetesClient.validateHostConnectivity({ executor });
      await kubernetesClient.validateTokenReviewerPermissions({ executor });
    } else if (tokenReviewMode === KubernetesTokenReviewMode.Api && kubernetesHost) {
      const executor = this.$probeExecutor(gatewayId, { kubernetesHost, caCert, verifyTlsCertificate });
      if (logged) logger.info({ gatewayId, kubernetesHost }, "Validating Kubernetes connectivity through gateway");
      await kubernetesClient.validateHostConnectivity({ executor });
      if (tokenReviewerJwt) await kubernetesClient.validateTokenReviewerPermissions({ executor, tokenReviewerJwt });
    }
  }

  // Without a kubernetesHost the gateway reviews with its own service account; with one it tunnels TCP to that host.
  private $probeExecutor(
    gatewayId: string,
    options?: { kubernetesHost?: string; caCert?: string; verifyTlsCertificate?: boolean }
  ): TKubernetesProbeExecutor {
    const useGatewayServiceAccount = !options?.kubernetesHost;
    let targetHost: string | undefined;
    let targetPort: number | undefined;
    if (options?.kubernetesHost) {
      const parsedUrl = new URL(options.kubernetesHost);
      targetHost = parsedUrl.hostname;
      targetPort = parsedUrl.port ? Number(parsedUrl.port) : 443;
    }

    return async (method, path, body, headers) => {
      const response: TKubernetesProbeResponse | undefined = await this.$throughGateway(
        {
          gatewayId,
          reviewTokenThroughGateway: useGatewayServiceAccount,
          targetHost,
          targetPort,
          caCert: options?.caCert,
          verifyTlsCertificate: options?.verifyTlsCertificate
        },
        (host, port, httpsAgent) =>
          this.deps.kubernetesClient.sendThroughTunnel({
            method,
            url: `${host}:${port}${path}`,
            body,
            headers: useGatewayServiceAccount
              ? { "x-infisical-action": GatewayHttpProxyActions.UseGatewayK8sServiceAccount }
              : headers,
            httpsAgent
          })
      );
      if (!response) {
        throw new RuleViolationError({
          name: "GatewayConnectionError",
          message: "Failed to get response from gateway"
        });
      }
      return response;
    };
  }

  // Opens a tunnel through the gateway, or through a healthy member of the pool with failover, and runs the callback
  // against its local port.
  private async $throughGateway<T>(
    route: TGatewayRoute,
    callback: (host: string, port: number, httpsAgent?: https.Agent) => Promise<T>
  ): Promise<T> {
    const { gatewayConnectionService, gatewayRoutingService, kubernetesClient } = this.deps;
    let httpsAgent: https.Agent | undefined;
    if (!route.reviewTokenThroughGateway) {
      httpsAgent = kubernetesClient.tunnelHttpsAgent({
        caCert: route.caCert,
        verifyTlsCertificate: route.verifyTlsCertificate,
        servername: route.targetHost
      });
    }
    const target = { targetHost: route.targetHost ?? GATEWAY_AUTH_DEFAULT_HOST, targetPort: route.targetPort ?? 443 };

    const proxy = (details: TGatewayV2ConnectionDetails) =>
      gatewayConnectionService.withProxy(
        (port) =>
          callback(route.reviewTokenThroughGateway ? "http://localhost" : "https://localhost", port, httpsAgent),
        {
          protocol: route.reviewTokenThroughGateway ? GatewayProxyProtocol.Http : GatewayProxyProtocol.Tcp,
          ...details,
          httpsAgent
        }
      );

    if (route.gatewayPoolId) {
      const { result } = await gatewayRoutingService.runWithPoolFailover(
        { poolId: route.gatewayPoolId },
        async (gatewayId) => {
          const details = await gatewayConnectionService.getPlatformConnectionDetailsByGatewayId({
            gatewayId,
            ...target
          });
          if (!details) {
            throw new EntityNotFoundError({
              message: `Connection details for gateway with ID '${gatewayId}' not found`
            });
          }
          return proxy(details);
        }
      );
      return result;
    }

    const gatewayId = route.gatewayId as string;
    const details = await gatewayConnectionService.getPlatformConnectionDetailsByGatewayId({ gatewayId, ...target });
    // Falling through here would silently bypass the gateway this config is pinned to.
    if (!details) throw new EntityNotFoundError({ message: getMissingGatewayMessage(gatewayId) });
    return proxy(details);
  }

  // The review result from the API server, straight or through the config's gateway or pool.
  private async $reviewToken({
    kubernetesAuth,
    identity,
    serviceAccountJwt
  }: {
    kubernetesAuth: KubernetesAuth;
    identity: Identity;
    serviceAccountJwt: string;
  }): Promise<TCreateTokenReviewResponse | undefined> {
    const { decryptor } = await this.deps.kmsDataKeyService.createCipherPairWithDataKey({
      type: KmsDataKey.Organization,
      orgId: identity.orgId
    });
    const caCert = kubernetesAuth.encryptedKubernetesCaCertificate
      ? decryptor({ cipherTextBlob: kubernetesAuth.encryptedKubernetesCaCertificate }).toString()
      : "";
    if (this.deps.config.isCloud) logger.info(`Processing k8s auth for the identity=${identity.id}`);

    const { kubernetesClient } = this.deps;
    const gatewayPoolId = kubernetesAuth.gatewayPoolId ?? undefined;
    const gatewayId = gatewayPoolId ? undefined : (kubernetesAuth.gatewayV2Id ?? undefined);

    if (kubernetesAuth.tokenReviewMode === KubernetesTokenReviewMode.Gateway) {
      if (!kubernetesAuth.gatewayV2Id && !kubernetesAuth.gatewayPoolId) {
        throw new RuleViolationError({
          message: "Gateway or Gateway Pool is required when token review mode is set to Gateway"
        });
      }
      return this.$throughGateway(
        {
          gatewayId,
          gatewayPoolId,
          caCert: caCert || undefined,
          verifyTlsCertificate: kubernetesAuth.verifyTlsCertificate,
          reviewTokenThroughGateway: true
        },
        (host, port) =>
          kubernetesClient.reviewWithGatewayServiceAccount({
            identityId: kubernetesAuth.identityId,
            gatewayIdForLog: kubernetesAuth.gatewayV2Id ?? kubernetesAuth.gatewayPoolId,
            host,
            port,
            serviceAccountJwt,
            allowedAudience: kubernetesAuth.allowedAudience
          })
      );
    }

    if (kubernetesAuth.tokenReviewMode === KubernetesTokenReviewMode.Api) {
      const { kubernetesHost } = kubernetesAuth;
      const apiServer = kubernetesAuth.apiServerTarget();
      if (!kubernetesHost || !apiServer) {
        throw new RuleViolationError({ message: "Kubernetes host is required when token review mode is set to API" });
      }

      const reviewWithReviewerJwt = ({
        host,
        port,
        isThroughGateway
      }: {
        host: string;
        port?: number;
        isThroughGateway: boolean;
      }) => {
        logger.info({ host, port }, "tokenReviewCallbackRaw: Processing kubernetes token review using raw API");
        // Without a stored reviewer JWT the incoming token reviews itself.
        const tokenReviewerJwt = kubernetesAuth.encryptedKubernetesTokenReviewerJwt
          ? decryptor({ cipherTextBlob: kubernetesAuth.encryptedKubernetesTokenReviewerJwt }).toString()
          : serviceAccountJwt;
        return kubernetesClient.reviewWithReviewerJwt({
          identityId: kubernetesAuth.identityId,
          host,
          port,
          kubernetesHost,
          tokenReviewerJwt,
          serviceAccountJwt,
          allowedAudience: kubernetesAuth.allowedAudience,
          caCert: caCert || undefined,
          verifyTlsCertificate: kubernetesAuth.verifyTlsCertificate,
          isThroughGateway
        });
      };

      if (kubernetesAuth.gatewayV2Id || kubernetesAuth.gatewayPoolId) {
        return this.$throughGateway(
          {
            gatewayId,
            gatewayPoolId,
            targetHost: apiServer.host,
            targetPort: apiServer.port ?? 443,
            caCert: caCert || undefined,
            verifyTlsCertificate: kubernetesAuth.verifyTlsCertificate,
            reviewTokenThroughGateway: false
          },
          (host, port) => reviewWithReviewerJwt({ host, port, isThroughGateway: true })
        );
      }
      return reviewWithReviewerJwt({ host: kubernetesHost, isThroughGateway: false });
    }

    throw new RuleViolationError({ message: `Invalid token review mode: ${kubernetesAuth.tokenReviewMode}` });
  }
}
