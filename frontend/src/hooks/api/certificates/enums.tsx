export enum CertStatus {
  ACTIVE = "active",
  RENEWED = "renewed",
  EXPIRED = "expired",
  REVOKED = "revoked",
  DELETED = "deleted"
}

export enum CertKeyAlgorithm {
  RSA_2048 = "RSA_2048",
  RSA_3072 = "RSA_3072",
  RSA_4096 = "RSA_4096",
  ECDSA_P256 = "EC_prime256v1",
  ECDSA_P384 = "EC_secp384r1",
  ECDSA_P521 = "EC_secp521r1",
  ML_DSA_44 = "ML-DSA-44",
  ML_DSA_65 = "ML-DSA-65",
  ML_DSA_87 = "ML-DSA-87",
  MLDSA44_ECDSA_P256_SHA256 = "MLDSA44-ECDSA-P256-SHA256",
  MLDSA44_ED25519_SHA512 = "MLDSA44-Ed25519-SHA512",
  MLDSA65_ECDSA_P256_SHA512 = "MLDSA65-ECDSA-P256-SHA512",
  MLDSA65_ED25519_SHA512 = "MLDSA65-Ed25519-SHA512",
  MLDSA65_RSA3072_PSS_SHA512 = "MLDSA65-RSA3072-PSS-SHA512",
  MLDSA87_ECDSA_P384_SHA512 = "MLDSA87-ECDSA-P384-SHA512"
}

export enum CrlReason {
  UNSPECIFIED = "UNSPECIFIED",
  KEY_COMPROMISE = "KEY_COMPROMISE",
  CA_COMPROMISE = "CA_COMPROMISE",
  AFFILIATION_CHANGED = "AFFILIATION_CHANGED",
  SUPERSEDED = "SUPERSEDED",
  CESSATION_OF_OPERATION = "CESSATION_OF_OPERATION",
  CERTIFICATE_HOLD = "CERTIFICATE_HOLD",
  // REMOVE_FROM_CRL = "REMOVE_FROM_CRL",
  PRIVILEGE_WITHDRAWN = "PRIVILEGE_WITHDRAWN",
  A_A_COMPROMISE = "A_A_COMPROMISE"
}

export enum CertificateRevocationSource {
  MicrosoftIntune = "microsoft-intune",
  SameCertificate = "same-certificate"
}

export enum CertKeyUsage {
  DIGITAL_SIGNATURE = "digital_signature",
  KEY_ENCIPHERMENT = "key_encipherment",
  NON_REPUDIATION = "non_repudiation",
  DATA_ENCIPHERMENT = "data_encipherment",
  KEY_AGREEMENT = "key_agreement",
  KEY_CERT_SIGN = "key_cert_sign",
  CRL_SIGN = "crl_sign",
  ENCIPHER_ONLY = "encipher_only",
  DECIPHER_ONLY = "decipher_only"
}

export enum CertExtendedKeyUsage {
  CLIENT_AUTH = "client_auth",
  SERVER_AUTH = "server_auth",
  CODE_SIGNING = "code_signing",
  EMAIL_PROTECTION = "email_protection",
  TIMESTAMPING = "time_stamping",
  OCSP_SIGNING = "ocsp_signing",
  SMART_CARD_LOGON = "smart_card_logon",
  KDC_AUTH = "kdc_auth",
  ANY_PURPOSE = "any_purpose"
}

export enum CertificateRenewalKeySource {
  New = "new",
  Reuse = "reuse",
  Csr = "csr"
}

export enum CertSource {
  Issued = "issued",
  Discovered = "discovered",
  Imported = "imported"
}

// How a revocation, deletion or renewal reached Infisical.
export enum CertificateChangeVia {
  Ui = "ui",
  Api = "api",
  Terraform = "terraform",
  Cli = "cli",
  KubernetesOperator = "kubernetes-operator",
  Sdk = "sdk",
  ApprovalRequest = "approval-request",
  AutoRenewal = "auto-renewal",
  ExpiredCertificateCleanup = "expired-certificate-cleanup",
  MicrosoftIntune = "microsoft-intune",
  CertificateAuthority = "certificate-authority",
  CodeSigningCleanup = "code-signing-cleanup",
  Est = "est",
  Scep = "scep",
  MicrosoftAutoenrollment = "microsoft-autoenrollment",
  Mcp = "mcp"
}

export enum CertificateRequestStatus {
  PENDING_APPROVAL = "pending_approval",
  PENDING = "pending",
  PENDING_VALIDATION = "pending_validation",
  ISSUED = "issued",
  FAILED = "failed",
  REJECTED = "rejected"
}

export enum CertificateIssuerKind {
  Internal = "internal",
  External = "external"
}
