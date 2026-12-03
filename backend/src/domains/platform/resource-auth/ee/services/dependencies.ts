import { TReadOptions } from "@app/domains/lib/data-access";
import { TStoreLocks } from "@app/domains/lib/transactions";

import { EnrollmentToken } from "../models/enrollment-token";
import { ResourceAuthBinding } from "../models/resource-auth-binding";
import { TResourceRef } from "../models/resource-ref";

// One binding per resource (partial unique index per FK column). The binding holds its method's config row, so a store
// call reads or writes resource_auth_methods together with resource_{aws,gcp,kubernetes}_auths.
export type TResourceAuthBindingStore = {
  findByResource(resource: TResourceRef, options?: TReadOptions): Promise<ResourceAuthBinding | null>;
  findById(id: string, options?: TReadOptions): Promise<ResourceAuthBinding | null>;
  insert(binding: ResourceAuthBinding): Promise<void>;
  // Persists the method and its config: the other methods' config rows are deleted, the current one upserted.
  save(binding: ResourceAuthBinding): Promise<void>;
  // Bindings whose Kubernetes review is proxied through this gateway or pool.
  listKubernetesReviewers(
    through: { gatewayId: string } | { gatewayPoolId: string },
    options?: TReadOptions
  ): Promise<ResourceAuthBinding[]>;
};

export type TEnrollmentTokenStore = {
  findByHash(tokenHash: string, options?: TReadOptions): Promise<EnrollmentToken | null>;
  hasPending(bindingId: string, options?: TReadOptions): Promise<boolean>;
  insert(token: EnrollmentToken): Promise<void>;
  // False when the row was already gone, which is how a second use of a single-use token is detected.
  deleteById(id: string): Promise<boolean>;
  deleteForBinding(bindingId: string): Promise<number>;
};

// Declared exception (see AGENTS.md): the auth-method view of a legacy identity-bound gateway or relay shows the
// identity's name until Machine Identities is a domain.
export type TLegacyIdentityNameStore = {
  findName(identityId: string, options?: TReadOptions): Promise<string | null>;
};

export type TResourceAuthStores = {
  resourceAuthBindingStore: TResourceAuthBindingStore;
  enrollmentTokenStore: TEnrollmentTokenStore;
  locks: TStoreLocks;
};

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

export type TKubernetesClient = {
  // Refuses a host that resolves to a private or internal address. Does a DNS lookup.
  assertHostAllowed(kubernetesHost: string): Promise<void>;
  buildDirectExecutor(input: {
    kubernetesHost: string;
    caCertificate?: string;
    verifyTlsCertificate: boolean;
  }): TKubernetesExecutorTarget;
  // Config-time probe: /version is reachable and the reviewer may create TokenReviews.
  validateReachable(input: {
    executor: TKubernetesRequestExecutor;
    target: string;
    tokenReviewerJwt?: string;
    isGatewayReviewer: boolean;
  }): Promise<void>;
  reviewServiceAccountToken(input: {
    jwt: string;
    executor: TKubernetesRequestExecutor;
    target: string;
    tokenReviewerJwt: string;
    isGatewayReviewer: boolean;
    allowedAudience: string;
    errorContext: TLoginErrorContext;
  }): Promise<{ namespace: string; serviceAccountName: string; audiences: string[] }>;
};

export type TLoginErrorContext = { resourceId: string; orgId: string; resourceName: string };

export type TAwsStsClient = {
  // Sends the caller's signed GetCallerIdentity request to STS and returns who signed it.
  getCallerIdentity(input: {
    iamHttpRequestMethod: string;
    iamRequestBody: string;
    iamRequestHeaders: string;
    errorContext: TLoginErrorContext;
  }): Promise<{ account: string; arn: string }>;
};

export type TGcpIdentity = {
  email: string;
  computeEngineDetails?: { project_id: string; zone: string; instance_id?: string; instance_name?: string };
};

export type TGcpTokenClient = {
  // Verifies a GCE ID token or an IAM-signed JWT whose audience must be the resource id.
  verify(input: {
    type: "gce" | "iam";
    jwt: string;
    audience: string;
    errorContext: TLoginErrorContext;
  }): Promise<TGcpIdentity>;
};

export type TAccessTokenSigner = {
  // Non-expiring: the owner's tokenVersion check in the auth plugin is the only kill switch.
  sign(payload: Record<string, unknown>): string;
};
