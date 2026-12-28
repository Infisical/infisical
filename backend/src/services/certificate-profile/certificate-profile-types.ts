import {
  TPkiCertificateProfiles,
  TPkiCertificateProfilesInsert,
  TPkiCertificateProfilesUpdate
} from "@app/db/schemas/pki-certificate-profiles";

import {
  CertExtendedKeyUsageType,
  CertKeyAlgorithm,
  CertKeyUsageType,
  CertSignatureAlgorithm,
  CertSubjectAlternativeNameType
} from "../certificate-common/certificate-constants";
import { TProfileCustomExtension } from "../certificate-common/certificate-extension-fns";

export enum EnrollmentType {
  API = "api",
  EST = "est",
  ACME = "acme",
  SCEP = "scep",
  MICROSOFT_AUTOENROLLMENT = "microsoft-autoenrollment"
}

export const PROFILE_ENROLLMENT_TYPES = [
  EnrollmentType.API,
  EnrollmentType.EST,
  EnrollmentType.ACME,
  EnrollmentType.SCEP
] as const;

export const ISSUER_NAMED_ENROLLMENT_TYPES: ReadonlySet<string> = new Set([EnrollmentType.MICROSOFT_AUTOENROLLMENT]);

export const RENEWAL_LINKED_ENROLLMENT_TYPES: ReadonlySet<string> = new Set([EnrollmentType.MICROSOFT_AUTOENROLLMENT]);

export const ENROLLMENT_TYPE_NAME_MAP: Record<EnrollmentType, string> = {
  [EnrollmentType.API]: "API",
  [EnrollmentType.EST]: "EST",
  [EnrollmentType.ACME]: "ACME",
  [EnrollmentType.SCEP]: "SCEP",
  [EnrollmentType.MICROSOFT_AUTOENROLLMENT]: "Microsoft Autoenrollment"
};

export enum IssuerType {
  CA = "ca",
  SELF_SIGNED = "self-signed"
}

export type TCertificateProfileDefaults = {
  ttlDays?: number;
  commonName?: string;
  keyAlgorithm?: CertKeyAlgorithm;
  signatureAlgorithm?: CertSignatureAlgorithm;
  keyUsages?: CertKeyUsageType[];
  extendedKeyUsages?: CertExtendedKeyUsageType[];
  basicConstraints?: { isCA: boolean; pathLength?: number };
  organization?: string;
  organizationalUnit?: string;
  country?: string;
  state?: string;
  locality?: string;
  subjectAltNames?: { type: CertSubjectAlternativeNameType; value: string }[];
  domainComponents?: string[];
  customExtensions?: TProfileCustomExtension[];
};

export type TCertificateProfile = Omit<
  TPkiCertificateProfiles,
  "enrollmentType" | "issuerType" | "externalConfigs" | "defaults"
> & {
  enrollmentType: EnrollmentType;
  issuerType: IssuerType;
  externalConfigs?: Record<string, unknown> | null;
  defaults?: TCertificateProfileDefaults | null;
};

export type TCertificateProfileInsert = Omit<
  TPkiCertificateProfilesInsert,
  "enrollmentType" | "issuerType" | "externalConfigs" | "defaults"
> & {
  enrollmentType: EnrollmentType;
  issuerType: IssuerType;
  externalConfigs?: Record<string, unknown> | null;
  defaults?: TCertificateProfileDefaults | null;
};

export type TCertificateProfileUpdate = Omit<
  TPkiCertificateProfilesUpdate,
  "enrollmentType" | "issuerType" | "externalConfigs" | "defaults" | "caId" | "certificatePolicyId"
> & {
  enrollmentType?: EnrollmentType;
  issuerType?: IssuerType;
  externalConfigs?: Record<string, unknown> | null;
  defaults?: TCertificateProfileDefaults | null;
  estConfig?: {
    disableBootstrapCaValidation?: boolean;
    passphrase?: string;
    caChain?: string;
  };
  apiConfig?: {
    autoRenew?: boolean;
    renewBeforeDays?: number;
  };
  acmeConfig?: {
    skipDnsOwnershipVerification?: boolean;
    skipEabBinding?: boolean;
  };
  scepConfig?: {
    challengeType?: string;
    challengePassword?: string;
    includeCaCertInResponse?: boolean;
    allowCertBasedRenewal?: boolean;
    dynamicChallengeExpiryMinutes?: number;
    dynamicChallengeMaxPending?: number;
  };
};

export type TCertificateProfileWithConfigs = TCertificateProfile & {
  project?: {
    id: string;
    orgId: string;
  };
  certificateAuthority?: {
    id: string;
    projectId: string;
    status: string;
    name: string;
    isExternal?: boolean;
    externalType?: string;
    productNameId?: string;
    keyAlgorithm?: string | null;
  };
  certificatePolicy?: {
    id: string;
    projectId: string;
    name: string;
    description?: string;
  };
  estConfig?: {
    id: string;
    disableBootstrapCaValidation: boolean;
    passphrase: string;
    caChain: string;
  };
  apiConfig?: {
    id: string;
    autoRenew: boolean;
    renewBeforeDays?: number;
  };
  acmeConfig?: {
    id: string;
    directoryUrl: string;
    encryptedEabSecret?: Buffer;
    skipDnsOwnershipVerification?: boolean;
    skipEabBinding?: boolean;
  };
  scepConfig?: {
    id: string;
    scepEndpointUrl: string;
    raCertificatePem: string;
    raCertExpiresAt: Date;
    includeCaCertInResponse: boolean;
    allowCertBasedRenewal: boolean;
    challengeType: string;
    challengeEndpointUrl?: string;
    dynamicChallengeExpiryMinutes?: number;
    dynamicChallengeMaxPending?: number;
  };
};

export interface TCertificateProfileCertificate {
  id: string;
  serialNumber: string;
  cn: string;
  status: string;
  notBefore: Date;
  notAfter: Date;
  revokedAt: Date | null;
  deletedAt: Date | null;
  createdAt: Date;
}
