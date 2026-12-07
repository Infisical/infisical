import { ReadFrom } from "@app/domains/lib/data-access";
import { TTransaction } from "@app/domains/lib/transactions";

import {
  GcpAuthType,
  KubernetesTokenReviewMode,
  ResourceAuthMethodType,
  TSettableAuthMethod
} from "../models/auth-method";
import { ResourceType, TResourceRef } from "../models/resource-ref";

// One shape for both routes to a Kubernetes API server: straight out from Infisical, or tunnelled through a gateway.
export type TKubernetesRequestExecutor = <T = unknown>(
  method: "get" | "post",
  path: string,
  body?: object,
  headers?: Record<string, string>
) => Promise<{ status: number; data: T }>;

export type TKubernetesExecutorTarget = {
  executor: TKubernetesRequestExecutor;
  // What error messages name as the destination.
  target: string;
};

// Builds the executor for a review proxied through a gateway or pool. Gateway owns it: it checks the gateway or pool
// belongs to the org and resolves connection details. RA calls it only for a proxied config, and refuses a proxied
// config when the caller passed none.
export type TKubernetesProxyResolver = (input: {
  orgId: string;
  gatewayV2Id: string | null;
  gatewayPoolId: string | null;
  // Absent in gateway review mode, where the gateway calls its own API server.
  kubernetesHost?: string;
  caCertificate?: string;
  verifyTlsCertificate: boolean;
}) => Promise<TKubernetesExecutorTarget>;

export type TAwsConfigInput = {
  allowedPrincipalArns: string;
  allowedAccountIds: string;
};

export type TGcpConfigInput = {
  type: GcpAuthType;
  allowedServiceAccounts: string;
  allowedProjects: string;
  allowedZones: string;
};

export type TKubernetesConfigInput = {
  // Omitted only in gateway review mode, where the gateway calls its own API server.
  kubernetesHost?: string | null;
  allowedNamespaces: string;
  allowedNames: string;
  allowedAudience: string;
  verifyTlsCertificate: boolean;
  caCertificate?: string;
  tokenReviewerJwt?: string;
  tokenReviewMode?: KubernetesTokenReviewMode;
  gatewayV2Id?: string | null;
  gatewayPoolId?: string | null;
};

// What decides where a TokenReview is sent and with which credential.
export type TKubernetesDestinationInput = Pick<
  TKubernetesConfigInput,
  | "kubernetesHost"
  | "caCertificate"
  | "tokenReviewerJwt"
  | "verifyTlsCertificate"
  | "tokenReviewMode"
  | "gatewayV2Id"
  | "gatewayPoolId"
>;

// A missing key means "keep the stored value"; null means "clear it".
export type TEncryptedKubernetesSecrets = {
  encryptedKubernetesCaCertificate?: Buffer | null;
  encryptedKubernetesTokenReviewerJwt?: Buffer | null;
};

export type TSetAuthMethodInput =
  | ({ method: ResourceAuthMethodType.Aws } & TAwsConfigInput)
  | ({ method: ResourceAuthMethodType.Gcp } & TGcpConfigInput)
  | ({ method: ResourceAuthMethodType.Kubernetes } & TKubernetesConfigInput)
  | { method: ResourceAuthMethodType.Token };

// Secrets arrive already encrypted (encryptKubernetesSecrets, before the caller's transaction).
export type TBindAuthMethodInput =
  | { method: ResourceAuthMethodType.Aws; config: TAwsConfigInput }
  | { method: ResourceAuthMethodType.Gcp; config: TGcpConfigInput }
  | {
      method: ResourceAuthMethodType.Kubernetes;
      config: TKubernetesConfigInput & TEncryptedKubernetesSecrets;
    }
  | { method: ResourceAuthMethodType.Token };

// The CA certificate round-trips because it is public key material. The reviewer JWT is a live cluster credential, so
// only its presence is reported.
export type TKubernetesAuthMethodConfigView = {
  id: string;
  // Empty when the review runs through a gateway's own service account.
  kubernetesHost: string;
  tokenReviewMode: string;
  gatewayId: string | null;
  gatewayPoolId: string | null;
  allowedNamespaces: string;
  allowedNames: string;
  allowedAudience: string;
  verifyTlsCertificate: boolean;
  caCertificate: string;
  hasTokenReviewerJwt: boolean;
  createdAt: Date;
  updatedAt: Date;
};

export type TAuthMethodView =
  | {
      method: ResourceAuthMethodType.Aws;
      config: TAwsConfigInput & { id: string; createdAt: Date; updatedAt: Date };
    }
  | {
      method: ResourceAuthMethodType.Gcp;
      config: TGcpConfigInput & { id: string; createdAt: Date; updatedAt: Date };
    }
  | {
      method: ResourceAuthMethodType.Kubernetes;
      config: TKubernetesAuthMethodConfigView;
    }
  | {
      method: ResourceAuthMethodType.Token;
      config: Record<string, never>;
    }
  | {
      method: ResourceAuthMethodType.Identity;
      config: { identityId: string; identityName: string | null };
    };

export type TResourceAuthTransaction = {
  bind(input: { resource: TResourceRef; authMethod: TBindAuthMethodInput }): Promise<void>;
  // Throws RuleViolationError "Enrollment token has already been used" when it is already gone.
  consumeEnrollmentToken(enrollmentTokenId: string): Promise<void>;
  // Drops the resource's unused enrollment tokens (revoke).
  dropPendingTokens(resource: TResourceRef): Promise<void>;
};

export type TKubernetesProxyOf = {
  gatewayV2Id: string | null;
  gatewayPoolId: string | null;
  tokenReviewMode: KubernetesTokenReviewMode;
};

export type TResourceAuthMethodService = {
  // Null when nothing is configured. A legacy identity-bound resource returns the identity view with the identity's name.
  // readFrom Primary right after the caller committed a bind, where a lagging replica would miss it.
  getView(input: {
    resource: TResourceRef;
    orgId: string;
    legacyIdentityId: string | null;
    readFrom?: ReadFrom;
  }): Promise<TAuthMethodView | null>;
  // The configured method without opening its config, for revokes: a missing config row or a Kubernetes CA that no
  // longer decrypts must not stop an admin from cutting off a token. Null when nothing is configured.
  findMethod(resource: TResourceRef): Promise<TSettableAuthMethod | null>;
  // Does not bump the resource's tokenVersion: running resources keep their JWT until they next enroll.
  setMethod(input: {
    resource: TResourceRef;
    orgId: string;
    legacyIdentityId: string | null;
    authMethod: TSetAuthMethodInput;
    proxyResolver?: TKubernetesProxyResolver;
  }): Promise<TAuthMethodView>;
  // Config-time check, with network calls: call it before opening a transaction.
  preflightKubernetes(input: {
    orgId: string;
    config: TKubernetesDestinationInput;
    proxyResolver?: TKubernetesProxyResolver;
  }): Promise<void>;
  // Call before opening a transaction: the KMS round-trip must not hold a pool connection.
  encryptKubernetesSecrets(
    orgId: string,
    input: { caCertificate?: string; tokenReviewerJwt?: string }
  ): Promise<TEncryptedKubernetesSecrets>;
  // True when there is something to invalidate: a live JWT (tokenVersion > 0) or an unused enrollment token.
  canRevoke(input: { resource: TResourceRef; tokenVersion: number; legacyIdentityId: string | null }): Promise<boolean>;
  // For Gateway's delete guard and chain walk.
  listKubernetesReviewers(through: { gatewayId: string } | { gatewayPoolId: string }): Promise<TResourceRef[]>;
  // Reads the primary: owners compare it with an edit they are about to save.
  findKubernetesProxyOf(resource: TResourceRef): Promise<TKubernetesProxyOf | null>;
  within(tx: TTransaction): TResourceAuthTransaction;
};

export type TResourceLoginService = {
  verifyAws(input: {
    resource: TResourceRef;
    orgId: string;
    resourceName: string;
    iamHttpRequestMethod: string;
    iamRequestBody: string;
    iamRequestHeaders: string;
  }): Promise<{ configId: string; principalArn: string; accountId: string }>;
  verifyGcp(input: {
    resource: TResourceRef;
    orgId: string;
    resourceName: string;
    jwt: string;
  }): Promise<{ configId: string; serviceAccountEmail: string; projectId?: string; zone?: string }>;
  verifyKubernetes(input: {
    resource: TResourceRef;
    orgId: string;
    resourceName: string;
    jwt: string;
    proxyResolver?: TKubernetesProxyResolver;
  }): Promise<{ configId: string; namespace: string; serviceAccountName: string }>;
  // Reads only. The caller consumes the token inside its own transaction through within(tx).consumeEnrollmentToken.
  verifyEnrollmentToken(input: {
    token: string;
    expectedResourceType: ResourceType;
  }): Promise<{ resource: TResourceRef; enrollmentTokenId: string }>;
};

export type TResourceTokenService = {
  // Refuses unless the binding's method is token. Replaces any pending token. Does not bump tokenVersion, so a running
  // resource keeps working until it enrolls with the new token.
  mintEnrollmentToken(input: {
    resource: TResourceRef;
    orgId: string;
  }): Promise<{ id: string; token: string; expiresAt: Date; ttl: number; createdAt: Date }>;
  issueAccessToken(input: { resource: TResourceRef; orgId: string; tokenVersion: number }): string;
};
