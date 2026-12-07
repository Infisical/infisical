import { findOnReplicaThenPrimary } from "@app/domains/lib/data-access";
import { AuthenticationRefusedError, RuleViolationError } from "@app/domains/lib/errors";
import { KmsDataKey, TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";

import { GcpAuthType, LoginFailureReason, ResourceAuthMethodType } from "../../../ce/models/auth-method";
import { RESOURCE_LABEL, ResourceType, TResourceRef } from "../../../ce/models/resource-ref";
import {
  TKubernetesExecutorTarget,
  TKubernetesProxyResolver,
  TResourceLoginService
} from "../../../ce/services/dependencies";
import { AwsAuthConfig } from "../../models/aws-auth-config";
import { EnrollmentToken } from "../../models/enrollment-token";
import { GcpAuthConfig } from "../../models/gcp-auth-config";
import { KubernetesAuthConfig } from "../../models/kubernetes-auth-config";
import { ResourceAuthBinding } from "../../models/resource-auth-binding";
import {
  TAwsStsClient,
  TEnrollmentTokenStore,
  TGcpTokenClient,
  TKubernetesClient,
  TLoginErrorContext,
  TResourceAuthBindingStore
} from "../dependencies";

type TLoginMethod = ResourceAuthMethodType.Aws | ResourceAuthMethodType.Gcp | ResourceAuthMethodType.Kubernetes;

const METHOD_LABEL: Record<TLoginMethod, string> = {
  [ResourceAuthMethodType.Aws]: "AWS",
  [ResourceAuthMethodType.Gcp]: "GCP",
  [ResourceAuthMethodType.Kubernetes]: "Kubernetes"
};

const notLinkedError = () => new RuleViolationError({ message: "Enrollment token is not linked to a resource" });

export class ResourceLoginService implements TResourceLoginService {
  constructor(
    private readonly resourceAuthBindingStore: TResourceAuthBindingStore,
    private readonly enrollmentTokenStore: TEnrollmentTokenStore,
    private readonly kmsDataKeyService: TKmsDataKeyService,
    private readonly awsStsClient: TAwsStsClient,
    private readonly gcpTokenClient: TGcpTokenClient,
    private readonly kubernetesClient: TKubernetesClient
  ) {}

  async verifyAws({
    resource,
    orgId,
    resourceName,
    iamHttpRequestMethod,
    iamRequestBody,
    iamRequestHeaders
  }: {
    resource: TResourceRef;
    orgId: string;
    resourceName: string;
    iamHttpRequestMethod: string;
    iamRequestBody: string;
    iamRequestHeaders: string;
  }) {
    const errorContext: TLoginErrorContext = { resourceId: resource.id, orgId, resourceName };
    const { config, configId } = await this.loadConfig(
      resource,
      errorContext,
      ResourceAuthMethodType.Aws,
      (binding) => binding.awsConfig
    );

    const { account, arn } = await this.awsStsClient.getCallerIdentity({
      iamHttpRequestMethod,
      iamRequestBody,
      iamRequestHeaders,
      errorContext
    });
    config.assertCallerAllowed({ account, arn }, errorContext);

    return { configId, principalArn: arn, accountId: account };
  }

  async verifyGcp({
    resource,
    orgId,
    resourceName,
    jwt
  }: {
    resource: TResourceRef;
    orgId: string;
    resourceName: string;
    jwt: string;
  }) {
    const errorContext: TLoginErrorContext = { resourceId: resource.id, orgId, resourceName };
    const { config, configId } = await this.loadConfig(
      resource,
      errorContext,
      ResourceAuthMethodType.Gcp,
      (binding) => binding.gcpConfig
    );

    const identity = await this.gcpTokenClient.verify({
      type: config.type === GcpAuthType.Iam ? "iam" : "gce",
      jwt,
      audience: resource.id,
      errorContext
    });
    config.assertCallerAllowed(identity, errorContext);

    return {
      configId,
      serviceAccountEmail: identity.email,
      projectId: identity.computeEngineDetails?.project_id,
      zone: identity.computeEngineDetails?.zone
    };
  }

  async verifyKubernetes({
    resource,
    orgId,
    resourceName,
    jwt,
    proxyResolver
  }: {
    resource: TResourceRef;
    orgId: string;
    resourceName: string;
    jwt: string;
    proxyResolver?: TKubernetesProxyResolver;
  }) {
    const errorContext: TLoginErrorContext = { resourceId: resource.id, orgId, resourceName };
    const { config, configId } = await this.loadConfig(
      resource,
      errorContext,
      ResourceAuthMethodType.Kubernetes,
      (binding) => binding.kubernetesConfig
    );

    const { caCertificate, tokenReviewerJwt } = await this.decryptKubernetesSecrets(config, orgId);
    // Only a proxied review can be done by the gateway: a direct one always reviews from Infisical.
    const isGatewayReviewer = config.isProxied && config.isGatewayReviewer;
    const { executor, target } = await this.buildKubernetesExecutor({
      config,
      orgId,
      caCertificate,
      isGatewayReviewer,
      proxyResolver
    });

    const reviewed = await this.kubernetesClient.reviewServiceAccountToken({
      jwt,
      executor,
      target,
      tokenReviewerJwt,
      isGatewayReviewer,
      allowedAudience: config.allowedAudience,
      errorContext
    });
    config.assertServiceAccountAllowed(reviewed, errorContext);

    return { configId, namespace: reviewed.namespace, serviceAccountName: reviewed.serviceAccountName };
  }

  async verifyEnrollmentToken({ token, expectedResourceType }: { token: string; expectedResourceType: ResourceType }) {
    // A token is usually presented seconds after it is minted, so a miss on the replica is checked on the primary.
    const enrollmentToken = await findOnReplicaThenPrimary(
      (options) => this.enrollmentTokenStore.findByHash(EnrollmentToken.hash(token), options),
      () => new RuleViolationError({ message: "Invalid enrollment token" })
    );

    if (enrollmentToken.isExpired(new Date())) {
      await this.enrollmentTokenStore.deleteById(enrollmentToken.id).catch(() => {});
      throw new RuleViolationError({ message: "Enrollment token has expired" });
    }

    const binding = await findOnReplicaThenPrimary(
      (options) => this.resourceAuthBindingStore.findById(enrollmentToken.bindingId, options),
      notLinkedError
    );

    const { resource } = binding;
    if (resource.type !== expectedResourceType) {
      throw new RuleViolationError({
        message: `Enrollment token belongs to a ${resource.type}, not a ${expectedResourceType}`
      });
    }

    return { resource, enrollmentTokenId: enrollmentToken.id };
  }

  private async loadConfig<C extends AwsAuthConfig | GcpAuthConfig | KubernetesAuthConfig>(
    resource: TResourceRef,
    errorContext: TLoginErrorContext,
    method: TLoginMethod,
    configOf: (binding: ResourceAuthBinding) => C | null
  ): Promise<{ config: C; configId: string }> {
    const refusal = (reasonCode: LoginFailureReason) =>
      new AuthenticationRefusedError({
        message: `${RESOURCE_LABEL[resource.type]} is not configured for ${METHOD_LABEL[method]} authentication`,
        details: { reasonCode, ...errorContext }
      });

    const binding = await this.resourceAuthBindingStore.findByResource(resource);
    if (!binding || binding.method !== method) throw refusal(LoginFailureReason.MethodMismatch);

    const config = configOf(binding);
    // A stored config always has an id; one without is treated as missing rather than reported with an empty id.
    if (!config?.id) throw refusal(LoginFailureReason.ConfigMissing);

    return { config, configId: config.id };
  }

  private async decryptKubernetesSecrets(config: KubernetesAuthConfig, orgId: string) {
    let caCertificate = "";
    let tokenReviewerJwt = "";
    if (config.encryptedKubernetesCaCertificate || config.encryptedKubernetesTokenReviewerJwt) {
      const { decryptor } = await this.kmsDataKeyService.createCipherPairWithDataKey({
        type: KmsDataKey.Organization,
        orgId
      });
      if (config.encryptedKubernetesCaCertificate) {
        caCertificate = decryptor({ cipherTextBlob: config.encryptedKubernetesCaCertificate }).toString();
      }
      if (config.encryptedKubernetesTokenReviewerJwt) {
        tokenReviewerJwt = decryptor({ cipherTextBlob: config.encryptedKubernetesTokenReviewerJwt }).toString();
      }
    }
    return { caCertificate, tokenReviewerJwt };
  }

  private async buildKubernetesExecutor({
    config,
    orgId,
    caCertificate,
    isGatewayReviewer,
    proxyResolver
  }: {
    config: KubernetesAuthConfig;
    orgId: string;
    caCertificate: string;
    isGatewayReviewer: boolean;
    proxyResolver?: TKubernetesProxyResolver;
  }): Promise<TKubernetesExecutorTarget> {
    if (!config.isProxied) {
      if (!config.kubernetesHost) {
        throw new RuleViolationError({
          message: "A Kubernetes host is required unless the review runs via a gateway."
        });
      }
      return this.kubernetesClient.buildDirectExecutor({
        kubernetesHost: config.kubernetesHost,
        caCertificate,
        verifyTlsCertificate: config.verifyTlsCertificate
      });
    }

    // In gateway review mode the gateway calls its own API server, so no host is involved.
    const proxiedHost = isGatewayReviewer ? undefined : config.kubernetesHost;
    if (!isGatewayReviewer && !proxiedHost) {
      throw new RuleViolationError({
        message: "A Kubernetes host is required when the review mode is the token reviewer JWT."
      });
    }

    if (!proxyResolver) {
      throw new RuleViolationError({
        message:
          "The gateway selected to review Kubernetes tokens is not reachable. It must be enrolled and connected before another gateway can authenticate through it."
      });
    }

    return proxyResolver({
      orgId,
      gatewayV2Id: config.gatewayV2Id,
      gatewayPoolId: config.gatewayPoolId,
      kubernetesHost: proxiedHost ?? undefined,
      caCertificate,
      verifyTlsCertificate: config.verifyTlsCertificate
    });
  }
}
