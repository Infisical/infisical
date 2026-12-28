import { ReadFrom } from "@app/domains/lib/data-access";
import { EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";
import { TTransaction, TTransactionRunner } from "@app/domains/lib/transactions";
import { KmsDataKey, TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";

import {
  GcpAuthType,
  KubernetesTokenReviewMode,
  ResourceAuthMethodType,
  TSettableAuthMethod
} from "../../../ce/models/auth-method";
import { RESOURCE_LABEL, TResourceRef } from "../../../ce/models/resource-ref";
import {
  TAuthMethodView,
  TKubernetesProxyOf,
  TBindAuthMethodInput,
  TEncryptedKubernetesSecrets,
  TKubernetesDestinationInput,
  TKubernetesProxyResolver,
  TKubernetesRequestExecutor,
  TResourceAuthMethodService,
  TResourceAuthTransaction,
  TSetAuthMethodInput
} from "../../../ce/services/dependencies";
import { AwsAuthConfig } from "../../models/aws-auth-config";
import { GcpAuthConfig } from "../../models/gcp-auth-config";
import { KubernetesAuthConfig } from "../../models/kubernetes-auth-config";
import { ResourceAuthBinding, TAuthConfig } from "../../models/resource-auth-binding";
import {
  TEnrollmentTokenStore,
  TKubernetesClient,
  TLegacyIdentityNameStore,
  TResourceAuthBindingStore,
  TResourceAuthStores
} from "../dependencies";

const bindingLockKey = (resource: TResourceRef) => `resource-auth-binding:${resource.type}:${resource.id}`;

const UNREACHABLE_PROXY_MESSAGE =
  "The gateway selected to review Kubernetes tokens is not reachable. It must be enrolled and connected before another gateway can authenticate through it.";

type TResolvedExecutor = { executor: TKubernetesRequestExecutor; target: string; isGatewayReviewer: boolean };

const buildConfig = (
  authMethod: TBindAuthMethodInput,
  // Same-method config being replaced, so its row is updated in place rather than recreated.
  previous: TAuthConfig | null
): TAuthConfig | null => {
  const kept = previous ? { id: previous.id, createdAt: previous.createdAt } : {};
  switch (authMethod.method) {
    case ResourceAuthMethodType.Aws:
      return AwsAuthConfig.create({
        ...kept,
        allowedPrincipalArns: authMethod.config.allowedPrincipalArns,
        allowedAccountIds: authMethod.config.allowedAccountIds
      });
    case ResourceAuthMethodType.Gcp:
      return GcpAuthConfig.create({
        ...kept,
        type: authMethod.config.type,
        allowedServiceAccounts: authMethod.config.allowedServiceAccounts,
        allowedProjects: authMethod.config.allowedProjects,
        allowedZones: authMethod.config.allowedZones
      });
    case ResourceAuthMethodType.Kubernetes: {
      const { config } = authMethod;
      const stored = previous instanceof KubernetesAuthConfig ? previous : null;
      return KubernetesAuthConfig.create({
        ...kept,
        kubernetesHost: config.kubernetesHost || null,
        tokenReviewMode: config.tokenReviewMode ?? KubernetesTokenReviewMode.Api,
        gatewayV2Id: config.gatewayV2Id ?? null,
        gatewayPoolId: config.gatewayPoolId ?? null,
        allowedNamespaces: config.allowedNamespaces,
        allowedNames: config.allowedNames,
        allowedAudience: config.allowedAudience,
        verifyTlsCertificate: config.verifyTlsCertificate,
        encryptedKubernetesCaCertificate:
          config.encryptedKubernetesCaCertificate !== undefined
            ? config.encryptedKubernetesCaCertificate
            : (stored?.encryptedKubernetesCaCertificate ?? null),
        encryptedKubernetesTokenReviewerJwt:
          config.encryptedKubernetesTokenReviewerJwt !== undefined
            ? config.encryptedKubernetesTokenReviewerJwt
            : (stored?.encryptedKubernetesTokenReviewerJwt ?? null)
      });
    }
    default:
      return null;
  }
};

const toBindInput = (authMethod: TSetAuthMethodInput, secrets: TEncryptedKubernetesSecrets): TBindAuthMethodInput => {
  switch (authMethod.method) {
    case ResourceAuthMethodType.Aws: {
      const { method, ...config } = authMethod;
      return { method, config };
    }
    case ResourceAuthMethodType.Gcp: {
      const { method, ...config } = authMethod;
      return { method, config };
    }
    case ResourceAuthMethodType.Kubernetes: {
      const { method, ...config } = authMethod;
      return { method, config: { ...config, ...secrets } };
    }
    default:
      return { method: ResourceAuthMethodType.Token };
  }
};

export class ResourceAuthMethodService implements TResourceAuthMethodService {
  constructor(
    private readonly transactionRunner: TTransactionRunner<TResourceAuthStores>,
    private readonly resourceAuthBindingStore: TResourceAuthBindingStore,
    private readonly enrollmentTokenStore: TEnrollmentTokenStore,
    private readonly legacyIdentityNameStore: TLegacyIdentityNameStore,
    private readonly kmsDataKeyService: TKmsDataKeyService,
    private readonly kubernetesClient: TKubernetesClient
  ) {}

  async getView({
    resource,
    orgId,
    legacyIdentityId,
    readFrom
  }: {
    resource: TResourceRef;
    orgId: string;
    legacyIdentityId: string | null;
    readFrom?: ReadFrom;
  }): Promise<TAuthMethodView | null> {
    // The identity is the authoritative legacy-state signal and overrides any binding.
    if (legacyIdentityId) {
      const identityName = await this.legacyIdentityNameStore.findName(legacyIdentityId);
      return {
        method: ResourceAuthMethodType.Identity,
        config: { identityId: legacyIdentityId, identityName }
      };
    }

    const binding = await this.resourceAuthBindingStore.findByResource(resource, { readFrom });
    if (!binding) return null;
    return this.$toView(binding, orgId);
  }

  async findMethod(resource: TResourceRef): Promise<TSettableAuthMethod | null> {
    const binding = await this.resourceAuthBindingStore.findByResource(resource);
    return binding?.method ?? null;
  }

  async setMethod({
    resource,
    orgId,
    legacyIdentityId,
    authMethod,
    proxyResolver
  }: {
    resource: TResourceRef;
    orgId: string;
    legacyIdentityId: string | null;
    authMethod: TSetAuthMethodInput;
    proxyResolver?: TKubernetesProxyResolver;
  }): Promise<TAuthMethodView> {
    const resourceLabel = RESOURCE_LABEL[resource.type];
    if (legacyIdentityId) {
      throw new RuleViolationError({
        message: `This ${resourceLabel.toLowerCase()} is using legacy machine identity auth. Create a new ${resourceLabel.toLowerCase()} with the desired auth method instead of migrating this one.`
      });
    }

    let encryptedKubernetesSecrets: TEncryptedKubernetesSecrets = {};
    if (authMethod.method === ResourceAuthMethodType.Kubernetes) {
      // Primary: a replica that has not seen a just-created binding would read as a method change and drop the
      // stored secrets.
      const current = await this.resourceAuthBindingStore.findByResource(resource, { readFrom: ReadFrom.Primary });

      // Switching in from another method has no stored secret to preserve, so omitted means null.
      const isMethodChange = current?.method !== ResourceAuthMethodType.Kubernetes;

      // Validate against the credentials that will actually be stored. An omitted secret keeps the stored one, so
      // validating with only what this request carried would check a different config than the one a resource
      // later logs in with.
      let effectiveCa = authMethod.caCertificate;
      let effectiveReviewer = authMethod.tokenReviewerJwt;
      let destinationChanged = false;
      const stored = isMethodChange ? null : current?.kubernetesConfig;
      if (!isMethodChange && (effectiveCa === undefined || effectiveReviewer === undefined)) {
        const { decryptor } = await this.kmsDataKeyService.createCipherPairWithDataKey({
          type: KmsDataKey.Organization,
          orgId
        });
        const storedCa = stored?.encryptedKubernetesCaCertificate
          ? decryptor({ cipherTextBlob: stored.encryptedKubernetesCaCertificate }).toString()
          : undefined;

        destinationChanged = stored ? stored.destinationChangedFrom(authMethod, storedCa) : true;

        // The CA is public key material, so it always carries over.
        if (effectiveCa === undefined && storedCa !== undefined) {
          effectiveCa = storedCa;
        }

        // Only reuse the stored token against a destination it has already been validated against.
        if (effectiveReviewer === undefined && !destinationChanged && stored?.encryptedKubernetesTokenReviewerJwt) {
          effectiveReviewer = decryptor({ cipherTextBlob: stored.encryptedKubernetesTokenReviewerJwt }).toString();
        }
      }

      await this.$validateKubernetes(
        orgId,
        { ...authMethod, caCertificate: effectiveCa, tokenReviewerJwt: effectiveReviewer },
        proxyResolver
      );

      encryptedKubernetesSecrets = await this.encryptKubernetesSecrets(orgId, {
        caCertificate: authMethod.caCertificate ?? (isMethodChange ? "" : undefined),
        // Dropped rather than carried over when the destination moves. Keeping it would have the next login send a
        // credential the operator never authorised for that address, and refusing the save instead just walls off an
        // ordinary host edit. The view reports it as no longer configured, so the change is visible.
        tokenReviewerJwt: authMethod.tokenReviewerJwt ?? (isMethodChange || destinationChanged ? "" : undefined)
      });
    }

    const bindInput = toBindInput(authMethod, encryptedKubernetesSecrets);
    const saved = await this.transactionRunner.run(async ({ stores }) => {
      // Two first saves for the same resource would both insert and one would hit the unique index.
      await stores.locks.acquire(bindingLockKey(resource));
      const existing = await stores.resourceAuthBindingStore.findByResource(resource);
      if (!existing) {
        await stores.resourceAuthBindingStore.insert(
          ResourceAuthBinding.create({ resource, method: authMethod.method, config: buildConfig(bindInput, null) })
        );
      } else {
        const previousMethod = existing.method;
        existing.changeMethod(
          authMethod.method,
          buildConfig(bindInput, previousMethod === authMethod.method ? existing.config : null)
        );
        await stores.resourceAuthBindingStore.save(existing);
        if (previousMethod === ResourceAuthMethodType.Token && authMethod.method !== ResourceAuthMethodType.Token) {
          await stores.enrollmentTokenStore.deleteForBinding(existing.id);
        }
      }
      return stores.resourceAuthBindingStore.findByResource(resource);
    });

    if (!saved) {
      throw new EntityNotFoundError({ message: "Auth method not found after set" });
    }
    return this.$toView(saved, orgId);
  }

  async preflightKubernetes({
    orgId,
    config,
    proxyResolver
  }: {
    orgId: string;
    config: TKubernetesDestinationInput;
    proxyResolver?: TKubernetesProxyResolver;
  }): Promise<void> {
    await this.$validateKubernetes(orgId, config, proxyResolver);
  }

  async encryptKubernetesSecrets(
    orgId: string,
    input: { caCertificate?: string; tokenReviewerJwt?: string }
  ): Promise<TEncryptedKubernetesSecrets> {
    if (input.caCertificate === undefined && input.tokenReviewerJwt === undefined) {
      return {};
    }

    const { encryptor } = await this.kmsDataKeyService.createCipherPairWithDataKey({
      type: KmsDataKey.Organization,
      orgId
    });

    const encrypt = (value: string) => {
      if (value === "") return null;
      return encryptor({ plainText: Buffer.from(value) }).cipherTextBlob;
    };

    return {
      ...(input.caCertificate !== undefined && {
        encryptedKubernetesCaCertificate: encrypt(input.caCertificate)
      }),
      ...(input.tokenReviewerJwt !== undefined && {
        encryptedKubernetesTokenReviewerJwt: encrypt(input.tokenReviewerJwt)
      })
    };
  }

  async canRevoke({
    resource,
    tokenVersion,
    legacyIdentityId
  }: {
    resource: TResourceRef;
    tokenVersion: number;
    legacyIdentityId: string | null;
  }): Promise<boolean> {
    if (legacyIdentityId) return false;
    if (tokenVersion > 0) return true;
    const binding = await this.resourceAuthBindingStore.findByResource(resource);
    if (!binding || binding.method !== ResourceAuthMethodType.Token) return false;
    return this.enrollmentTokenStore.hasPending(binding.id);
  }

  async listKubernetesReviewers(through: { gatewayId: string } | { gatewayPoolId: string }): Promise<TResourceRef[]> {
    const bindings = await this.resourceAuthBindingStore.listKubernetesReviewers(through);
    return bindings.map((binding) => binding.resource);
  }

  async findKubernetesProxyOf(resource: TResourceRef): Promise<TKubernetesProxyOf | null> {
    const binding = await this.resourceAuthBindingStore.findByResource(resource, { readFrom: ReadFrom.Primary });
    const config = binding?.kubernetesConfig;
    if (!config) return null;
    return {
      gatewayV2Id: config.gatewayV2Id,
      gatewayPoolId: config.gatewayPoolId,
      tokenReviewMode: config.tokenReviewMode
    };
  }

  within(tx: TTransaction): TResourceAuthTransaction {
    const transactionRunner = this.transactionRunner.within(tx);
    return {
      bind: ({ resource, authMethod }) =>
        transactionRunner.run(async ({ stores }) => {
          await stores.resourceAuthBindingStore.insert(
            ResourceAuthBinding.create({ resource, method: authMethod.method, config: buildConfig(authMethod, null) })
          );
        }),
      consumeEnrollmentToken: (enrollmentTokenId) =>
        transactionRunner.run(async ({ stores }) => {
          const deleted = await stores.enrollmentTokenStore.deleteById(enrollmentTokenId);
          if (!deleted) {
            throw new RuleViolationError({ message: "Enrollment token has already been used" });
          }
        }),
      dropPendingTokens: (resource) =>
        transactionRunner.run(async ({ stores }) => {
          const binding = await stores.resourceAuthBindingStore.findByResource(resource);
          if (binding) await stores.enrollmentTokenStore.deleteForBinding(binding.id);
        })
    };
  }

  // Host check (when Infisical dials it directly), route to the API server, then the reachability probe. Makes network
  // calls, so never inside a transaction.
  private async $validateKubernetes(
    orgId: string,
    config: TKubernetesDestinationInput,
    proxyResolver: TKubernetesProxyResolver | undefined
  ): Promise<void> {
    const isProxied = Boolean(config.gatewayV2Id ?? config.gatewayPoolId);
    if (!isProxied && config.kubernetesHost) {
      await this.kubernetesClient.assertHostAllowed(config.kubernetesHost);
    }

    const { executor, target, isGatewayReviewer } = await this.$resolveExecutor(orgId, config, proxyResolver);
    await this.kubernetesClient.validateReachable({
      executor,
      target,
      tokenReviewerJwt: config.tokenReviewerJwt,
      isGatewayReviewer
    });
  }

  private async $resolveExecutor(
    orgId: string,
    config: TKubernetesDestinationInput,
    proxyResolver: TKubernetesProxyResolver | undefined
  ): Promise<TResolvedExecutor> {
    const isProxied = Boolean(config.gatewayV2Id ?? config.gatewayPoolId);
    const isGatewayReviewer = config.tokenReviewMode === KubernetesTokenReviewMode.Gateway;

    if (!isProxied) {
      if (!config.kubernetesHost) {
        throw new RuleViolationError({
          message: "A Kubernetes host is required unless the review runs via a gateway."
        });
      }
      const direct = this.kubernetesClient.buildDirectExecutor({
        kubernetesHost: config.kubernetesHost,
        caCertificate: config.caCertificate,
        verifyTlsCertificate: config.verifyTlsCertificate
      });
      return { ...direct, isGatewayReviewer: false };
    }

    // In gateway review mode the gateway calls its own API server, so no host is involved.
    const proxiedHost = isGatewayReviewer ? undefined : config.kubernetesHost;
    if (!isGatewayReviewer && !proxiedHost) {
      throw new RuleViolationError({
        message: "A Kubernetes host is required when the review mode is the token reviewer JWT."
      });
    }

    if (!proxyResolver) {
      throw new RuleViolationError({ message: UNREACHABLE_PROXY_MESSAGE });
    }

    const proxied = await proxyResolver({
      orgId,
      gatewayV2Id: config.gatewayV2Id ?? null,
      gatewayPoolId: config.gatewayPoolId ?? null,
      kubernetesHost: proxiedHost ?? undefined,
      caCertificate: config.caCertificate,
      verifyTlsCertificate: config.verifyTlsCertificate
    });
    return { ...proxied, isGatewayReviewer };
  }

  private async $toView(binding: ResourceAuthBinding, orgId: string): Promise<TAuthMethodView> {
    const { resource } = binding;

    if (binding.method === ResourceAuthMethodType.Aws) {
      const config = binding.awsConfig;
      if (!config) {
        throw new EntityNotFoundError({ message: `AWS auth config missing for ${resource.type}` });
      }
      return {
        method: ResourceAuthMethodType.Aws,
        config: {
          id: config.id as string,
          allowedPrincipalArns: config.allowedPrincipalArns,
          allowedAccountIds: config.allowedAccountIds,
          createdAt: config.createdAt as Date,
          updatedAt: config.updatedAt as Date
        }
      };
    }

    if (binding.method === ResourceAuthMethodType.Gcp) {
      const config = binding.gcpConfig;
      if (!config) {
        throw new EntityNotFoundError({ message: `GCP auth config missing for ${resource.type}` });
      }
      return {
        method: ResourceAuthMethodType.Gcp,
        config: {
          id: config.id as string,
          type: config.type === GcpAuthType.Iam ? GcpAuthType.Iam : GcpAuthType.Gce,
          allowedServiceAccounts: config.allowedServiceAccounts,
          allowedProjects: config.allowedProjects,
          allowedZones: config.allowedZones,
          createdAt: config.createdAt as Date,
          updatedAt: config.updatedAt as Date
        }
      };
    }

    if (binding.method === ResourceAuthMethodType.Kubernetes) {
      const config = binding.kubernetesConfig;
      if (!config) {
        throw new EntityNotFoundError({ message: `Kubernetes auth config missing for ${resource.type}` });
      }

      let caCertificate = "";
      if (config.encryptedKubernetesCaCertificate) {
        const { decryptor } = await this.kmsDataKeyService.createCipherPairWithDataKey({
          type: KmsDataKey.Organization,
          orgId
        });
        caCertificate = decryptor({ cipherTextBlob: config.encryptedKubernetesCaCertificate }).toString();
      }

      return {
        method: ResourceAuthMethodType.Kubernetes,
        config: {
          id: config.id as string,
          kubernetesHost: config.kubernetesHost ?? "",
          tokenReviewMode: config.tokenReviewMode,
          gatewayId: config.gatewayV2Id ?? null,
          gatewayPoolId: config.gatewayPoolId ?? null,
          allowedNamespaces: config.allowedNamespaces,
          allowedNames: config.allowedNames,
          allowedAudience: config.allowedAudience,
          verifyTlsCertificate: config.verifyTlsCertificate,
          caCertificate,
          hasTokenReviewerJwt: config.hasTokenReviewerJwt,
          createdAt: config.createdAt as Date,
          updatedAt: config.updatedAt as Date
        }
      };
    }

    if (binding.method === ResourceAuthMethodType.Token) {
      return { method: ResourceAuthMethodType.Token, config: {} };
    }

    throw new RuleViolationError({ message: `Unknown auth method "${binding.method as TSettableAuthMethod}"` });
  }
}
