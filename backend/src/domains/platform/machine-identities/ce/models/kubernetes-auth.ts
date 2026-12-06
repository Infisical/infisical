import picomatch from "picomatch";
import RE2 from "re2";

import { AccessTokenPolicy } from "./access-token-policy";
import { newAuthMethodConfigRecord, policyOf, TAuthMethodConfigRecord } from "./auth-method-config";

// Frozen: the values the identity_kubernetes_auths.tokenReviewMode column holds and the API's mode names.
export enum KubernetesTokenReviewMode {
  Api = "api",
  Gateway = "gateway"
}

// Frozen: the EE auth template service and the frontend show the same strings for the same rules.
export const KUBERNETES_CONNECTION_MESSAGES = {
  HOST_REQUIRED: "When token review mode is set to API, a Kubernetes host must be provided",
  GATEWAY_REQUIRED: "When token review mode is set to Gateway, a gateway or gateway pool must be selected",
  GATEWAY_CONFLICT: "Cannot specify both a gateway and a gateway pool",
  CA_CERT_REQUIRED:
    "A CA certificate is required when TLS certificate verification is enabled. Either paste the Kubernetes API server's CA certificate or disable verification.",
  TLS_VERIFICATION_CONFLICT:
    "TLS certificate verification cannot be disabled when a CA certificate is provided. Either remove the CA certificate or enable verification."
} as const;

export type TKubernetesConnectionFields = {
  tokenReviewMode?: KubernetesTokenReviewMode | null;
  kubernetesHost?: string | null;
  caCert?: string | null;
  verifyTlsCertificate?: boolean;
  gatewayId?: string | null;
  gatewayPoolId?: string | null;
};

// The cross-field connection rules the attach route and a linked template's settings must both meet.
export const validateKubernetesConnectionFields = (
  fields: TKubernetesConnectionFields
): { path: string; message: string }[] => {
  const issues: { path: string; message: string }[] = [];
  const tokenReviewMode = fields.tokenReviewMode ?? KubernetesTokenReviewMode.Api;

  if (tokenReviewMode === KubernetesTokenReviewMode.Api && !fields.kubernetesHost) {
    issues.push({ path: "kubernetesHost", message: KUBERNETES_CONNECTION_MESSAGES.HOST_REQUIRED });
  }
  if (tokenReviewMode === KubernetesTokenReviewMode.Gateway && !fields.gatewayId && !fields.gatewayPoolId) {
    issues.push({ path: "gatewayId", message: KUBERNETES_CONNECTION_MESSAGES.GATEWAY_REQUIRED });
  }
  if (fields.gatewayId && fields.gatewayPoolId) {
    issues.push({ path: "gatewayPoolId", message: KUBERNETES_CONNECTION_MESSAGES.GATEWAY_CONFLICT });
  }
  if (tokenReviewMode === KubernetesTokenReviewMode.Api) {
    if (fields.verifyTlsCertificate && !fields.caCert?.length) {
      issues.push({ path: "caCert", message: KUBERNETES_CONNECTION_MESSAGES.CA_CERT_REQUIRED });
    }
    if (fields.verifyTlsCertificate === false && fields.caCert?.length) {
      issues.push({ path: "verifyTlsCertificate", message: KUBERNETES_CONNECTION_MESSAGES.TLS_VERIFICATION_CONFLICT });
    }
  }
  return issues;
};

// The retired gateway v1 gatewayId column is still set on rows that were pinned to a v1 gateway. Nothing can resolve
// it any more, but it still means "never dial this directly": reading only gatewayV2Id and gatewayPoolId would send
// the token reviewer JWT straight to the customer's API server from the platform.
export const isPinnedToRetiredGateway = (row: {
  gatewayId?: string | null;
  gatewayV2Id?: string | null;
  gatewayPoolId?: string | null;
}): boolean => Boolean(row.gatewayId) && !row.gatewayV2Id && !row.gatewayPoolId;

export type TKubernetesAuthRecord = TAuthMethodConfigRecord & {
  kubernetesHost?: string | null;
  // The retired columns the reviewer JWT and CA cert were stored in, carried as read.
  encryptedCaCert?: string | null;
  caCertIV?: string | null;
  caCertTag?: string | null;
  encryptedTokenReviewerJwt?: string | null;
  tokenReviewerJwtIV?: string | null;
  tokenReviewerJwtTag?: string | null;
  // Comma separated globs; empty does not restrict.
  allowedNamespaces: string;
  allowedNames: string;
  // Empty does not restrict.
  allowedAudience: string;
  // Under the identity's org data key.
  encryptedKubernetesTokenReviewerJwt?: Buffer | null;
  encryptedKubernetesCaCertificate?: Buffer | null;
  // The retired gateway v1 column (see isPinnedToRetiredGateway). The API's gatewayId is gatewayV2Id.
  gatewayId?: string | null;
  tokenReviewMode: string;
  gatewayV2Id?: string | null;
  gatewayPoolId?: string | null;
  verifyTlsCertificate: boolean;
  // The auth template the connection settings were copied from.
  templateId?: string | null;
  // The stored reviewer JWT came from the template, so the identity's admin never saw it.
  isTokenReviewerJwtTemplateSourced: boolean;
};

export type TKubernetesAuthSettings = Omit<TKubernetesAuthRecord, keyof TAuthMethodConfigRecord>;

export type TKubernetesReviewRefusal = { message: string; reasonCode: string };

// Buffers come back from structuredClone as plain Uint8Arrays.
const toBuffer = (value: Uint8Array | null | undefined) =>
  value && !Buffer.isBuffer(value) ? Buffer.from(value) : value;

const SCHEME_REGEX = new RE2("^https?:\\/\\/");

const matchesAny = (patterns: string, value: string) =>
  patterns
    .split(",")
    .map((pattern) => pattern.trim())
    .some((pattern) => pattern === value || picomatch.isMatch(value, pattern));

// An identity's Kubernetes Auth config: where service account tokens are reviewed and which accounts may log in.
export class KubernetesAuth {
  private constructor(private record: TKubernetesAuthRecord) {}

  static create(
    { identityId, policy, ...settings }: TKubernetesAuthSettings & { identityId: string; policy: AccessTokenPolicy },
    now: Date = new Date()
  ): KubernetesAuth {
    return new KubernetesAuth({
      ...newAuthMethodConfigRecord(identityId, policy, now),
      encryptedCaCert: null,
      caCertIV: null,
      caCertTag: null,
      encryptedTokenReviewerJwt: null,
      tokenReviewerJwtIV: null,
      tokenReviewerJwtTag: null,
      gatewayId: null,
      ...settings
    });
  }

  static restore(record: TKubernetesAuthRecord): KubernetesAuth {
    return new KubernetesAuth({
      ...record,
      encryptedKubernetesTokenReviewerJwt: toBuffer(record.encryptedKubernetesTokenReviewerJwt),
      encryptedKubernetesCaCertificate: toBuffer(record.encryptedKubernetesCaCertificate),
      accessTokenTrustedIps: [...(record.accessTokenTrustedIps ?? [])]
    });
  }

  get id(): string {
    return this.record.id;
  }

  get identityId(): string {
    return this.record.identityId;
  }

  get policy(): AccessTokenPolicy {
    return policyOf(this.record);
  }

  get kubernetesHost(): string | null {
    return this.record.kubernetesHost ?? null;
  }

  get tokenReviewMode(): string {
    return this.record.tokenReviewMode;
  }

  get allowedAudience(): string {
    return this.record.allowedAudience;
  }

  get gatewayV2Id(): string | null {
    return this.record.gatewayV2Id ?? null;
  }

  get gatewayPoolId(): string | null {
    return this.record.gatewayPoolId ?? null;
  }

  // The gateway the stored config sends through, counting the retired v1 column.
  get storedGatewayId(): string | null {
    return this.record.gatewayV2Id ?? this.record.gatewayId ?? null;
  }

  get verifyTlsCertificate(): boolean {
    return this.record.verifyTlsCertificate;
  }

  get templateId(): string | null {
    return this.record.templateId ?? null;
  }

  get isTokenReviewerJwtTemplateSourced(): boolean {
    return this.record.isTokenReviewerJwtTemplateSourced;
  }

  get encryptedKubernetesTokenReviewerJwt(): Buffer | null {
    return this.record.encryptedKubernetesTokenReviewerJwt ?? null;
  }

  get encryptedKubernetesCaCertificate(): Buffer | null {
    return this.record.encryptedKubernetesCaCertificate ?? null;
  }

  get isPinnedToRetiredGateway(): boolean {
    return isPinnedToRetiredGateway(this.record);
  }

  // The API server's host and port for API mode, the scheme dropped. The port is absent when the host names none.
  apiServerTarget(): { host: string; port?: number } | null {
    if (!this.record.kubernetesHost) return null;
    let { kubernetesHost } = this.record;
    if (kubernetesHost.startsWith("https://") || kubernetesHost.startsWith("http://")) {
      kubernetesHost = SCHEME_REGEX.replace(kubernetesHost, "");
    }
    const [host, port] = kubernetesHost.split(":");
    return { host, port: port ? Number(port) : undefined };
  }

  // In legacy order; null when the reviewed service account may log in.
  findReviewRefusal({
    namespace,
    name,
    audiences
  }: {
    namespace: string;
    name: string;
    audiences: string[];
  }): TKubernetesReviewRefusal | null {
    const { allowedNamespaces, allowedNames, allowedAudience } = this.record;
    if (allowedNamespaces && !matchesAny(allowedNamespaces, namespace)) {
      return { message: "Access denied: K8s namespace not allowed.", reasonCode: "namespace_not_allowed" };
    }
    if (allowedNames && !matchesAny(allowedNames, name)) {
      return { message: "Access denied: K8s name not allowed.", reasonCode: "name_not_allowed" };
    }
    if (allowedAudience && !audiences.some((audience) => audience === allowedAudience)) {
      return { message: "Access denied: K8s audience not allowed.", reasonCode: "audience_not_allowed" };
    }
    return null;
  }

  // A setting left out keeps its value; null clears it.
  update(settings: Partial<TKubernetesAuthSettings>, policy: AccessTokenPolicy): void {
    const changes = Object.fromEntries(Object.entries(settings).filter(([, value]) => value !== undefined));
    this.record = { ...this.record, ...changes, ...policy.toJSON() };
  }

  toJSON(): TKubernetesAuthRecord {
    return { ...this.record, accessTokenTrustedIps: [...this.record.accessTokenTrustedIps] };
  }
}
