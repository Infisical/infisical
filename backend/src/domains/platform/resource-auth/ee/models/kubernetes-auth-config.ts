import picomatch from "picomatch";

import { AuthenticationRefusedError, RuleViolationError } from "@app/domains/lib/errors";

import { KubernetesTokenReviewMode, LoginFailureReason } from "../../ce/models/auth-method";

export type TKubernetesAuthConfigRecord = {
  id?: string;
  kubernetesHost: string | null;
  tokenReviewMode: KubernetesTokenReviewMode;
  gatewayV2Id: string | null;
  gatewayPoolId: string | null;
  allowedNamespaces: string;
  allowedNames: string;
  allowedAudience: string;
  verifyTlsCertificate: boolean;
  encryptedKubernetesCaCertificate: Buffer | null;
  encryptedKubernetesTokenReviewerJwt: Buffer | null;
  createdAt?: Date;
  updatedAt?: Date;
};

export type TKubernetesDestination = {
  tokenReviewMode?: KubernetesTokenReviewMode;
  kubernetesHost?: string | null;
  gatewayV2Id?: string | null;
  gatewayPoolId?: string | null;
  verifyTlsCertificate: boolean;
  caCertificate?: string;
};

const matchesAnyPattern = (value: string, csv: string) =>
  csv
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
    .some((entry) => entry === value || picomatch.isMatch(value, entry));

// How a Kubernetes cluster's service accounts enroll a resource: where the TokenReview is sent and which namespaces,
// service account names and audience the reviewed token must match.
export class KubernetesAuthConfig {
  private constructor(
    private readonly idValue: string | undefined,
    private readonly kubernetesHostValue: string | null,
    private readonly tokenReviewModeValue: KubernetesTokenReviewMode,
    private readonly gatewayV2IdValue: string | null,
    private readonly gatewayPoolIdValue: string | null,
    private readonly allowedNamespacesValue: string,
    private readonly allowedNamesValue: string,
    private readonly allowedAudienceValue: string,
    private readonly verifyTlsCertificateValue: boolean,
    private readonly encryptedKubernetesCaCertificateValue: Buffer | null,
    private readonly encryptedKubernetesTokenReviewerJwtValue: Buffer | null,
    private readonly createdAtValue: Date | undefined,
    private readonly updatedAtValue: Date | undefined
  ) {}

  // Empty allowlists and a missing host are accepted here on purpose: the host is checked when the destination is
  // validated, and assertServiceAccountAllowed refuses an empty allowlist at login.
  static create(record: TKubernetesAuthConfigRecord): KubernetesAuthConfig {
    if (!Object.values(KubernetesTokenReviewMode).includes(record.tokenReviewMode)) {
      throw new RuleViolationError({
        message: `Unknown Kubernetes token review mode "${String(record.tokenReviewMode)}"`
      });
    }
    return KubernetesAuthConfig.restore(record);
  }

  static restore({
    id,
    kubernetesHost,
    tokenReviewMode,
    gatewayV2Id,
    gatewayPoolId,
    allowedNamespaces,
    allowedNames,
    allowedAudience,
    verifyTlsCertificate,
    encryptedKubernetesCaCertificate,
    encryptedKubernetesTokenReviewerJwt,
    createdAt,
    updatedAt
  }: TKubernetesAuthConfigRecord): KubernetesAuthConfig {
    return new KubernetesAuthConfig(
      id,
      kubernetesHost,
      tokenReviewMode,
      gatewayV2Id,
      gatewayPoolId,
      allowedNamespaces,
      allowedNames,
      allowedAudience,
      verifyTlsCertificate,
      encryptedKubernetesCaCertificate,
      encryptedKubernetesTokenReviewerJwt,
      createdAt,
      updatedAt
    );
  }

  get id(): string | undefined {
    return this.idValue;
  }

  get kubernetesHost(): string | null {
    return this.kubernetesHostValue;
  }

  get tokenReviewMode(): KubernetesTokenReviewMode {
    return this.tokenReviewModeValue;
  }

  get gatewayV2Id(): string | null {
    return this.gatewayV2IdValue;
  }

  get gatewayPoolId(): string | null {
    return this.gatewayPoolIdValue;
  }

  get allowedNamespaces(): string {
    return this.allowedNamespacesValue;
  }

  get allowedNames(): string {
    return this.allowedNamesValue;
  }

  get allowedAudience(): string {
    return this.allowedAudienceValue;
  }

  get verifyTlsCertificate(): boolean {
    return this.verifyTlsCertificateValue;
  }

  get encryptedKubernetesCaCertificate(): Buffer | null {
    return this.encryptedKubernetesCaCertificateValue;
  }

  get encryptedKubernetesTokenReviewerJwt(): Buffer | null {
    return this.encryptedKubernetesTokenReviewerJwtValue;
  }

  get createdAt(): Date | undefined {
    return this.createdAtValue;
  }

  get updatedAt(): Date | undefined {
    return this.updatedAtValue;
  }

  get isProxied(): boolean {
    return Boolean(this.gatewayV2IdValue ?? this.gatewayPoolIdValue);
  }

  get isGatewayReviewer(): boolean {
    return this.tokenReviewModeValue === KubernetesTokenReviewMode.Gateway;
  }

  get hasTokenReviewerJwt(): boolean {
    return Boolean(this.encryptedKubernetesTokenReviewerJwtValue);
  }

  assertServiceAccountAllowed(
    {
      namespace,
      serviceAccountName,
      audiences
    }: { namespace: string; serviceAccountName: string; audiences: string[] },
    errorContext: Record<string, unknown>
  ): void {
    // The route schema enforces this too, but reaching here with no allowlist would let any pod in the cluster enroll.
    if (!this.allowedNamespacesValue.trim() && !this.allowedNamesValue.trim()) {
      throw new AuthenticationRefusedError({
        message: "Access denied: Kubernetes auth method has no allowlist configured.",
        details: { reasonCode: LoginFailureReason.NoAllowlistConfigured, ...errorContext }
      });
    }

    if (this.allowedNamespacesValue.trim() && !matchesAnyPattern(namespace, this.allowedNamespacesValue)) {
      throw new AuthenticationRefusedError({
        message: `Access denied: Kubernetes namespace '${namespace}' is not allowed.`,
        details: { reasonCode: LoginFailureReason.NamespaceNotAllowed, namespace, serviceAccountName, ...errorContext }
      });
    }

    if (this.allowedNamesValue.trim() && !matchesAnyPattern(serviceAccountName, this.allowedNamesValue)) {
      throw new AuthenticationRefusedError({
        message: `Access denied: Kubernetes service account '${serviceAccountName}' is not allowed.`,
        details: { reasonCode: LoginFailureReason.NameNotAllowed, namespace, serviceAccountName, ...errorContext }
      });
    }

    if (this.allowedAudienceValue.trim() && !audiences.includes(this.allowedAudienceValue)) {
      throw new AuthenticationRefusedError({
        message: `Access denied: the service account token does not carry the required audience '${this.allowedAudienceValue}'.`,
        details: { reasonCode: LoginFailureReason.AudienceNotAllowed, namespace, serviceAccountName, ...errorContext }
      });
    }
  }

  // Everything that decides where the reviewer token would be sent, and who could read it in transit. The host alone is
  // not enough: the review mode, the proxying gateway, the trusted CA and TLS verification all move it somewhere it
  // was never validated against. `this` is the stored config, `storedCa` its decrypted CA.
  destinationChangedFrom(next: TKubernetesDestination, storedCa: string | undefined): boolean {
    return (
      this.tokenReviewModeValue !== (next.tokenReviewMode ?? KubernetesTokenReviewMode.Api) ||
      this.kubernetesHostValue !== (next.kubernetesHost ?? null) ||
      this.gatewayV2IdValue !== (next.gatewayV2Id ?? null) ||
      this.gatewayPoolIdValue !== (next.gatewayPoolId ?? null) ||
      this.verifyTlsCertificateValue !== next.verifyTlsCertificate ||
      (next.caCertificate !== undefined && next.caCertificate !== (storedCa ?? ""))
    );
  }

  toJSON(): TKubernetesAuthConfigRecord {
    return {
      id: this.idValue,
      kubernetesHost: this.kubernetesHostValue,
      tokenReviewMode: this.tokenReviewModeValue,
      gatewayV2Id: this.gatewayV2IdValue,
      gatewayPoolId: this.gatewayPoolIdValue,
      allowedNamespaces: this.allowedNamespacesValue,
      allowedNames: this.allowedNamesValue,
      allowedAudience: this.allowedAudienceValue,
      verifyTlsCertificate: this.verifyTlsCertificateValue,
      encryptedKubernetesCaCertificate: this.encryptedKubernetesCaCertificateValue,
      encryptedKubernetesTokenReviewerJwt: this.encryptedKubernetesTokenReviewerJwtValue,
      createdAt: this.createdAtValue,
      updatedAt: this.updatedAtValue
    };
  }
}
