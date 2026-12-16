import { TActorInput } from "@app/lib/types";

export type TLoginKubernetesAuthDTO = {
  identityId: string;
  jwt: string;
  organizationSlug?: string;
};

export enum IdentityKubernetesAuthTokenReviewMode {
  Api = "api",
  Gateway = "gateway"
}

export type TAttachKubernetesAuthDTO = {
  identityId: string;
  templateId?: string;
  kubernetesHost?: string | null;
  caCert?: string;
  verifyTlsCertificate?: boolean;
  tokenReviewerJwt?: string;
  tokenReviewMode?: IdentityKubernetesAuthTokenReviewMode;
  allowedNamespaces: string;
  allowedNames: string;
  allowedAudience?: string;
  gatewayId?: string | null;
  gatewayPoolId?: string | null;
  accessTokenTTL: number;
  accessTokenMaxTTL: number;
  accessTokenNumUsesLimit: number;
  accessTokenTrustedIps: { ipAddress: string }[];
  isActorSuperAdmin?: boolean;
} & TActorInput;

export type TUpdateKubernetesAuthDTO = {
  identityId: string;
  templateId?: string | null;
  kubernetesHost?: string | null;
  caCert?: string;
  verifyTlsCertificate?: boolean;
  tokenReviewerJwt?: string | null;
  tokenReviewMode?: IdentityKubernetesAuthTokenReviewMode;
  allowedNamespaces?: string;
  allowedNames?: string;
  allowedAudience?: string;
  gatewayId?: string | null;
  gatewayPoolId?: string | null;
  accessTokenTTL?: number;
  accessTokenMaxTTL?: number;
  accessTokenNumUsesLimit?: number;
  accessTokenTrustedIps?: { ipAddress: string }[];
  isActorSuperAdmin?: boolean;
} & TActorInput;

export type TGetKubernetesAuthDTO = {
  identityId: string;
} & TActorInput;

export type TKubernetesTokenRequest = {
  apiVersion: "authentication.k8s.io/v1";
  kind: "TokenRequest";
  spec: {
    audiences: string[];
    expirationSeconds: number;
  };
  status: {
    token: string;
  };
};

export type TRevokeKubernetesAuthDTO = {
  identityId: string;
  isActorSuperAdmin?: boolean;
} & TActorInput;
