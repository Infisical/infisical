import { RuleViolationError } from "@app/domains/lib/errors";

import { KubernetesTokenReviewMode, ResourceAuthMethodType, TSettableAuthMethod } from "../models/auth-method";
import { RESOURCE_LABEL, TResourceRef } from "../models/resource-ref";
import {
  TAuthMethodView,
  TKubernetesProxyOf,
  TBindAuthMethodInput,
  TEncryptedKubernetesSecrets,
  TKubernetesDestinationInput,
  TKubernetesProxyResolver,
  TResourceAuthMethodService,
  TResourceAuthTransaction,
  TSetAuthMethodInput
} from "../services/dependencies";
import { FakeResourceAuthState } from "./fake-resource-auth-state";

const ENCRYPTED_PREFIX = "encrypted:";

const decrypt = (blob?: Buffer | null) => blob?.toString().slice(ENCRYPTED_PREFIX.length) ?? "";

const toBindInput = (input: TSetAuthMethodInput): TBindAuthMethodInput => {
  switch (input.method) {
    case ResourceAuthMethodType.Aws: {
      const { method, ...config } = input;
      return { method, config };
    }
    case ResourceAuthMethodType.Gcp: {
      const { method, ...config } = input;
      return { method, config };
    }
    case ResourceAuthMethodType.Kubernetes: {
      const { method, ...config } = input;
      return {
        method,
        config: {
          ...config,
          encryptedKubernetesCaCertificate: config.caCertificate
            ? Buffer.from(ENCRYPTED_PREFIX + config.caCertificate)
            : null,
          encryptedKubernetesTokenReviewerJwt: config.tokenReviewerJwt
            ? Buffer.from(ENCRYPTED_PREFIX + config.tokenReviewerJwt)
            : null
        }
      };
    }
    default:
      return { method: ResourceAuthMethodType.Token };
  }
};

const toView = (id: string, input: TBindAuthMethodInput): TAuthMethodView => {
  const now = new Date();
  switch (input.method) {
    case ResourceAuthMethodType.Aws:
      return {
        method: input.method,
        config: {
          id,
          allowedPrincipalArns: input.config.allowedPrincipalArns,
          allowedAccountIds: input.config.allowedAccountIds,
          createdAt: now,
          updatedAt: now
        }
      };
    case ResourceAuthMethodType.Gcp:
      return {
        method: input.method,
        config: {
          id,
          type: input.config.type,
          allowedServiceAccounts: input.config.allowedServiceAccounts,
          allowedProjects: input.config.allowedProjects,
          allowedZones: input.config.allowedZones,
          createdAt: now,
          updatedAt: now
        }
      };
    case ResourceAuthMethodType.Kubernetes: {
      const { config } = input;
      return {
        method: input.method,
        config: {
          id,
          kubernetesHost: config.kubernetesHost ?? "",
          tokenReviewMode: config.tokenReviewMode ?? KubernetesTokenReviewMode.Api,
          gatewayId: config.gatewayV2Id ?? null,
          gatewayPoolId: config.gatewayPoolId ?? null,
          allowedNamespaces: config.allowedNamespaces,
          allowedNames: config.allowedNames,
          allowedAudience: config.allowedAudience,
          verifyTlsCertificate: config.verifyTlsCertificate,
          caCertificate: decrypt(config.encryptedKubernetesCaCertificate),
          hasTokenReviewerJwt: Boolean(config.encryptedKubernetesTokenReviewerJwt?.length),
          createdAt: now,
          updatedAt: now
        }
      };
    }
    default:
      return { method: ResourceAuthMethodType.Token, config: {} };
  }
};

const kubernetesProxyOf = (input: TBindAuthMethodInput) =>
  input.method === ResourceAuthMethodType.Kubernetes
    ? { gatewayV2Id: input.config.gatewayV2Id ?? null, gatewayPoolId: input.config.gatewayPoolId ?? null }
    : null;

// Bindings held in memory as views. `within` ignores the transaction: the fake has nothing to roll back.
// Same rule as the real service: an omitted CA carries over, an omitted reviewer JWT only while the destination is
// unchanged.
const carryOverKubernetesSecrets = (
  view: TAuthMethodView,
  previous: TAuthMethodView | undefined,
  input: TSetAuthMethodInput
): TAuthMethodView => {
  if (
    view.method !== ResourceAuthMethodType.Kubernetes ||
    previous?.method !== ResourceAuthMethodType.Kubernetes ||
    input.method !== ResourceAuthMethodType.Kubernetes
  ) {
    return view;
  }
  const next = view.config;
  const prior = previous.config;
  const destinationUnchanged =
    next.kubernetesHost === prior.kubernetesHost &&
    next.tokenReviewMode === prior.tokenReviewMode &&
    next.gatewayId === prior.gatewayId &&
    next.gatewayPoolId === prior.gatewayPoolId &&
    next.verifyTlsCertificate === prior.verifyTlsCertificate &&
    (input.caCertificate === undefined || input.caCertificate === prior.caCertificate);
  return {
    ...view,
    config: {
      ...next,
      caCertificate: input.caCertificate === undefined ? prior.caCertificate : next.caCertificate,
      hasTokenReviewerJwt:
        input.tokenReviewerJwt === undefined
          ? destinationUnchanged && prior.hasTokenReviewerJwt
          : next.hasTokenReviewerJwt
    }
  };
};

export class FakeResourceAuthMethodService implements TResourceAuthMethodService {
  readonly preflights: { orgId: string; config: TKubernetesDestinationInput }[] = [];

  readonly encryptions: { orgId: string; caCertificate?: string; tokenReviewerJwt?: string }[] = [];

  constructor(readonly state: FakeResourceAuthState = new FakeResourceAuthState()) {}

  async seed(input: { resource: TResourceRef; authMethod: TBindAuthMethodInput }): Promise<void> {
    await this.within().bind(input);
  }

  // Seeds a view as-is, for a test that only reads it back.
  seedView(resource: TResourceRef, view: TAuthMethodView): this {
    const proxy =
      view.method === ResourceAuthMethodType.Kubernetes
        ? { gatewayV2Id: view.config.gatewayId, gatewayPoolId: view.config.gatewayPoolId }
        : null;
    this.state.saveBinding({ id: this.state.nextId("binding"), resource, view, kubernetesProxy: proxy });
    return this;
  }

  async getView({
    resource,
    legacyIdentityId
  }: {
    resource: TResourceRef;
    orgId: string;
    legacyIdentityId: string | null;
  }): Promise<TAuthMethodView | null> {
    if (legacyIdentityId) {
      return { method: ResourceAuthMethodType.Identity, config: { identityId: legacyIdentityId, identityName: null } };
    }
    return this.state.findBinding(resource)?.view ?? null;
  }

  async findMethod(resource: TResourceRef): Promise<TSettableAuthMethod | null> {
    const view = this.state.findBinding(resource)?.view;
    return view && view.method !== ResourceAuthMethodType.Identity ? view.method : null;
  }

  async setMethod({
    resource,
    legacyIdentityId,
    authMethod
  }: {
    resource: TResourceRef;
    orgId: string;
    legacyIdentityId: string | null;
    authMethod: TSetAuthMethodInput;
    proxyResolver?: TKubernetesProxyResolver;
  }): Promise<TAuthMethodView> {
    if (legacyIdentityId) {
      const label = RESOURCE_LABEL[resource.type].toLowerCase();
      throw new RuleViolationError({
        message: `This ${label} is using legacy machine identity auth. Create a new ${label} with the desired auth method instead of migrating this one.`
      });
    }
    const existing = this.state.findBinding(resource);
    const id = existing?.id ?? this.state.nextId("binding");
    const bindInput = toBindInput(authMethod);
    const view = carryOverKubernetesSecrets(toView(id, bindInput), existing?.view, authMethod);
    if (existing?.view.method === ResourceAuthMethodType.Token && authMethod.method !== ResourceAuthMethodType.Token) {
      this.state.deleteEnrollmentTokensFor(id);
    }
    this.state.saveBinding({ id, resource, view, kubernetesProxy: kubernetesProxyOf(bindInput) });
    return view;
  }

  async preflightKubernetes(input: {
    orgId: string;
    config: TKubernetesDestinationInput;
    proxyResolver?: TKubernetesProxyResolver;
  }): Promise<void> {
    this.preflights.push({ orgId: input.orgId, config: input.config });
  }

  async encryptKubernetesSecrets(
    orgId: string,
    input: { caCertificate?: string; tokenReviewerJwt?: string }
  ): Promise<TEncryptedKubernetesSecrets> {
    this.encryptions.push({ orgId, ...input });
    const encrypt = (value?: string) => (value === undefined ? undefined : Buffer.from(ENCRYPTED_PREFIX + value));
    return {
      encryptedKubernetesCaCertificate: encrypt(input.caCertificate),
      encryptedKubernetesTokenReviewerJwt: encrypt(input.tokenReviewerJwt)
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
    const binding = this.state.findBinding(resource);
    if (!binding || binding.view.method !== ResourceAuthMethodType.Token) return false;
    return this.state.pendingEnrollmentTokens(binding.id).length > 0;
  }

  async listKubernetesReviewers(through: { gatewayId: string } | { gatewayPoolId: string }): Promise<TResourceRef[]> {
    return this.state
      .listBindings()
      .filter(({ kubernetesProxy }) =>
        "gatewayId" in through
          ? kubernetesProxy?.gatewayV2Id === through.gatewayId
          : kubernetesProxy?.gatewayPoolId === through.gatewayPoolId
      )
      .map(({ resource }) => resource);
  }

  async findKubernetesProxyOf(resource: TResourceRef): Promise<TKubernetesProxyOf | null> {
    const binding = this.state.findBinding(resource);
    if (!binding?.kubernetesProxy || binding.view.method !== ResourceAuthMethodType.Kubernetes) return null;
    return {
      ...binding.kubernetesProxy,
      tokenReviewMode: binding.view.config.tokenReviewMode as KubernetesTokenReviewMode
    };
  }

  within(): TResourceAuthTransaction {
    return {
      bind: async ({ resource, authMethod }) => {
        const id = this.state.nextId("binding");
        this.state.saveBinding({
          id,
          resource,
          view: toView(id, authMethod),
          kubernetesProxy: kubernetesProxyOf(authMethod)
        });
      },
      consumeEnrollmentToken: async (enrollmentTokenId) => {
        if (!this.state.deleteEnrollmentToken(enrollmentTokenId)) {
          throw new RuleViolationError({ message: "Enrollment token has already been used" });
        }
      },
      dropPendingTokens: async (resource) => {
        const binding = this.state.findBinding(resource);
        if (binding) this.state.deleteEnrollmentTokensFor(binding.id);
      }
    };
  }
}
