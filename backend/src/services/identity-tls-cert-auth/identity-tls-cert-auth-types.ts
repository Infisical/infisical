import { TIdentities, TIdentityTlsCertAuths } from "@app/db/schemas";
import { AccessToken } from "@app/domains/platform/machine-identities/ce/module";
import { TActorInput } from "@app/lib/types";

export type TLoginTlsCertAuthDTO = {
  identityId: string;
  clientCertificate: string;
  organizationSlug?: string;
};

export type TAttachTlsCertAuthDTO = {
  identityId: string;
  caCertificate: string;
  allowedCommonNames?: string | null;
  allowedSubjectAltNames?: string[] | null;
  verifyClientCertificateChain?: boolean;
  bindAccessTokenToCertificate?: boolean;
  accessTokenTTL: number;
  accessTokenMaxTTL: number;
  accessTokenNumUsesLimit: number;
  accessTokenTrustedIps: { ipAddress: string }[];
  isActorSuperAdmin?: boolean;
} & TActorInput;

export type TUpdateTlsCertAuthDTO = {
  identityId: string;
  caCertificate?: string;
  allowedCommonNames?: string | null;
  allowedSubjectAltNames?: string[] | null;
  verifyClientCertificateChain?: boolean;
  bindAccessTokenToCertificate?: boolean;
  accessTokenTTL?: number;
  accessTokenMaxTTL?: number;
  accessTokenNumUsesLimit?: number;
  accessTokenTrustedIps?: { ipAddress: string }[];
  isActorSuperAdmin?: boolean;
} & TActorInput;

export type TGetTlsCertAuthDTO = {
  identityId: string;
} & TActorInput;

export type TRevokeTlsCertAuthDTO = {
  identityId: string;
  isActorSuperAdmin?: boolean;
} & TActorInput;

export type TIdentityTlsCertAuthServiceFactory = {
  login: (dto: TLoginTlsCertAuthDTO) => Promise<{
    identityTlsCertAuth: TIdentityTlsCertAuths;
    accessToken: string;
    identityAccessToken: AccessToken;
    identity: TIdentities;
  }>;
  attachTlsCertAuth: (dto: TAttachTlsCertAuthDTO) => Promise<TIdentityTlsCertAuths>;
  updateTlsCertAuth: (dto: TUpdateTlsCertAuthDTO) => Promise<TIdentityTlsCertAuths>;
  revokeTlsCertAuth: (dto: TRevokeTlsCertAuthDTO) => Promise<TIdentityTlsCertAuths>;
  getTlsCertAuth: (dto: TGetTlsCertAuthDTO) => Promise<TIdentityTlsCertAuths & { caCertificate: string }>;
};
