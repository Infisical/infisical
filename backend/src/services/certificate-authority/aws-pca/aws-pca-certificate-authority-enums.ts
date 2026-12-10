import { RevocationReason, SigningAlgorithm } from "@aws-sdk/client-acm-pca";

import { CrlReason } from "@app/services/certificate/certificate-types";

/**
 * Maps an AWS PCA CA key algorithm (as returned by DescribeCertificateAuthority)
 * to a default signing algorithm compatible with that key type.
 *
 * The SigningAlgorithm in IssueCertificateCommand must match the CA's key type,
 * NOT the leaf certificate's key type.
 */
export const CA_KEY_ALGORITHM_TO_SIGNING_ALGORITHM_MAP: Record<string, SigningAlgorithm> = {
  RSA_2048: SigningAlgorithm.SHA256WITHRSA,
  RSA_3072: SigningAlgorithm.SHA384WITHRSA,
  RSA_4096: SigningAlgorithm.SHA512WITHRSA,
  EC_prime256v1: SigningAlgorithm.SHA256WITHECDSA,
  EC_secp384r1: SigningAlgorithm.SHA384WITHECDSA,
  EC_secp521r1: SigningAlgorithm.SHA512WITHECDSA,
  ML_DSA_44: SigningAlgorithm.ML_DSA_44,
  ML_DSA_65: SigningAlgorithm.ML_DSA_65,
  ML_DSA_87: SigningAlgorithm.ML_DSA_87
};

/**
 * Maps Infisical CRL reasons to AWS PCA revocation reasons.
 */
export const CRL_REASON_TO_REVOCATION_REASON_MAP: Record<CrlReason, RevocationReason> = {
  [CrlReason.UNSPECIFIED]: RevocationReason.UNSPECIFIED,
  [CrlReason.KEY_COMPROMISE]: RevocationReason.KEY_COMPROMISE,
  [CrlReason.CA_COMPROMISE]: RevocationReason.CERTIFICATE_AUTHORITY_COMPROMISE,
  [CrlReason.AFFILIATION_CHANGED]: RevocationReason.AFFILIATION_CHANGED,
  [CrlReason.SUPERSEDED]: RevocationReason.SUPERSEDED,
  [CrlReason.CESSATION_OF_OPERATION]: RevocationReason.CESSATION_OF_OPERATION,
  [CrlReason.CERTIFICATE_HOLD]: RevocationReason.UNSPECIFIED, // AWS PCA doesn't have CERTIFICATE_HOLD
  [CrlReason.PRIVILEGE_WITHDRAWN]: RevocationReason.PRIVILEGE_WITHDRAWN,
  [CrlReason.A_A_COMPROMISE]: RevocationReason.A_A_COMPROMISE
};

/**
 * The API+CSR passthrough template ARN for AWS PCA.
 * Extensions supplied via the ApiPassthrough parameter take precedence over
 * those in the CSR, which lets us control SAN criticality (RFC 5280 requires
 * SANs to be critical when the subject is empty — e.g. certbot CSRs).
 */
export const API_CSR_PASSTHROUGH_TEMPLATE_ARN =
  "arn:aws:acm-pca:::template/BlankEndEntityCertificate_APICSRPassthrough/V1";

// AWS sets CA:TRUE from the template, not from ApiPassthrough or the CSR, and only publishes
// templates for pathLen 0-3.
export const SUBORDINATE_CA_API_CSR_PASSTHROUGH_TEMPLATE_ARN_BY_PATH_LENGTH: Record<number, string> = {
  0: "arn:aws:acm-pca:::template/SubordinateCACertificate_PathLen0_APICSRPassthrough/V1",
  1: "arn:aws:acm-pca:::template/SubordinateCACertificate_PathLen1_APICSRPassthrough/V1",
  2: "arn:aws:acm-pca:::template/SubordinateCACertificate_PathLen2_APICSRPassthrough/V1",
  3: "arn:aws:acm-pca:::template/SubordinateCACertificate_PathLen3_APICSRPassthrough/V1"
};

// Mirrored in frontend CertificateIssuanceModal.tsx; update both.
export const AWS_PCA_MAX_CA_PATH_LENGTH = 3;
