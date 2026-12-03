import picomatch from "picomatch";

import { AuthenticationRefusedError } from "@app/domains/lib/errors";

import { KubernetesTokenReviewMode, LoginFailureReason } from "./auth-method";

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
  readonly id?: string;

  readonly kubernetesHost: string | null;

  readonly tokenReviewMode: KubernetesTokenReviewMode;

  readonly gatewayV2Id: string | null;

  readonly gatewayPoolId: string | null;

  readonly allowedNamespaces: string;

  readonly allowedNames: string;

  readonly allowedAudience: string;

  readonly verifyTlsCertificate: boolean;

  readonly encryptedKubernetesCaCertificate: Buffer | null;

  readonly encryptedKubernetesTokenReviewerJwt: Buffer | null;

  readonly createdAt?: Date;

  readonly updatedAt?: Date;

  constructor(record: TKubernetesAuthConfigRecord) {
    this.id = record.id;
    this.kubernetesHost = record.kubernetesHost;
    this.tokenReviewMode = record.tokenReviewMode;
    this.gatewayV2Id = record.gatewayV2Id;
    this.gatewayPoolId = record.gatewayPoolId;
    this.allowedNamespaces = record.allowedNamespaces;
    this.allowedNames = record.allowedNames;
    this.allowedAudience = record.allowedAudience;
    this.verifyTlsCertificate = record.verifyTlsCertificate;
    this.encryptedKubernetesCaCertificate = record.encryptedKubernetesCaCertificate;
    this.encryptedKubernetesTokenReviewerJwt = record.encryptedKubernetesTokenReviewerJwt;
    this.createdAt = record.createdAt;
    this.updatedAt = record.updatedAt;
  }

  get isProxied(): boolean {
    return Boolean(this.gatewayV2Id ?? this.gatewayPoolId);
  }

  get isGatewayReviewer(): boolean {
    return this.tokenReviewMode === KubernetesTokenReviewMode.Gateway;
  }

  get hasTokenReviewerJwt(): boolean {
    return Boolean(this.encryptedKubernetesTokenReviewerJwt);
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
    if (!this.allowedNamespaces.trim() && !this.allowedNames.trim()) {
      throw new AuthenticationRefusedError({
        message: "Access denied: Kubernetes auth method has no allowlist configured.",
        details: { reasonCode: LoginFailureReason.NoAllowlistConfigured, ...errorContext }
      });
    }

    if (this.allowedNamespaces.trim() && !matchesAnyPattern(namespace, this.allowedNamespaces)) {
      throw new AuthenticationRefusedError({
        message: `Access denied: Kubernetes namespace '${namespace}' is not allowed.`,
        details: { reasonCode: LoginFailureReason.NamespaceNotAllowed, namespace, serviceAccountName, ...errorContext }
      });
    }

    if (this.allowedNames.trim() && !matchesAnyPattern(serviceAccountName, this.allowedNames)) {
      throw new AuthenticationRefusedError({
        message: `Access denied: Kubernetes service account '${serviceAccountName}' is not allowed.`,
        details: { reasonCode: LoginFailureReason.NameNotAllowed, namespace, serviceAccountName, ...errorContext }
      });
    }

    if (this.allowedAudience.trim() && !audiences.includes(this.allowedAudience)) {
      throw new AuthenticationRefusedError({
        message: `Access denied: the service account token does not carry the required audience '${this.allowedAudience}'.`,
        details: { reasonCode: LoginFailureReason.AudienceNotAllowed, namespace, serviceAccountName, ...errorContext }
      });
    }
  }

  // Everything that decides where the reviewer token would be sent, and who could read it in transit. The host alone is
  // not enough: the review mode, the proxying gateway, the trusted CA and TLS verification all move it somewhere it
  // was never validated against. `this` is the stored config, `storedCa` its decrypted CA.
  destinationChangedFrom(next: TKubernetesDestination, storedCa: string | undefined): boolean {
    return (
      this.tokenReviewMode !== (next.tokenReviewMode ?? KubernetesTokenReviewMode.Api) ||
      this.kubernetesHost !== (next.kubernetesHost ?? null) ||
      this.gatewayV2Id !== (next.gatewayV2Id ?? null) ||
      this.gatewayPoolId !== (next.gatewayPoolId ?? null) ||
      this.verifyTlsCertificate !== next.verifyTlsCertificate ||
      (next.caCertificate !== undefined && next.caCertificate !== (storedCa ?? ""))
    );
  }

  toJSON(): TKubernetesAuthConfigRecord {
    return {
      id: this.id,
      kubernetesHost: this.kubernetesHost,
      tokenReviewMode: this.tokenReviewMode,
      gatewayV2Id: this.gatewayV2Id,
      gatewayPoolId: this.gatewayPoolId,
      allowedNamespaces: this.allowedNamespaces,
      allowedNames: this.allowedNames,
      allowedAudience: this.allowedAudience,
      verifyTlsCertificate: this.verifyTlsCertificate,
      encryptedKubernetesCaCertificate: this.encryptedKubernetesCaCertificate,
      encryptedKubernetesTokenReviewerJwt: this.encryptedKubernetesTokenReviewerJwt,
      createdAt: this.createdAt,
      updatedAt: this.updatedAt
    };
  }
}
