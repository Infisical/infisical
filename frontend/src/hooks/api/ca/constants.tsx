import { AppConnection } from "../appConnections/enums";
import {
  AcmeDnsProvider,
  CaCapability,
  CaStatus,
  CaType,
  GcpCasTier,
  InternalCaType
} from "./enums";
import { TUnifiedCertificateAuthority } from "./types";

export const caTypeToNameMap: { [K in InternalCaType]: string } = {
  [InternalCaType.ROOT]: "Root",
  [InternalCaType.INTERMEDIATE]: "Intermediate"
};

export const caStatusToNameMap: { [K in CaStatus]: string } = {
  [CaStatus.ACTIVE]: "Active",
  [CaStatus.DISABLED]: "Disabled",
  [CaStatus.PENDING_CERTIFICATE]: "Pending Certificate"
};

export const ACME_DNS_PROVIDER_NAME_MAP: Record<AcmeDnsProvider, string> = {
  [AcmeDnsProvider.ROUTE53]: "Route53",
  [AcmeDnsProvider.Cloudflare]: "Cloudflare",
  [AcmeDnsProvider.DNSMadeEasy]: "DNS Made Easy",
  [AcmeDnsProvider.AzureDNS]: "Azure DNS",
  [AcmeDnsProvider.PowerDns]: "PowerDNS",
  [AcmeDnsProvider.GcpCloudDns]: "Google Cloud DNS",
  [AcmeDnsProvider.UltraDNS]: "UltraDNS",
  [AcmeDnsProvider.Rfc2136]: "DNS Server (RFC 2136)"
};

export const ACME_DNS_PROVIDER_APP_CONNECTION_MAP: Record<AcmeDnsProvider, AppConnection> = {
  [AcmeDnsProvider.ROUTE53]: AppConnection.AWS,
  [AcmeDnsProvider.Cloudflare]: AppConnection.Cloudflare,
  [AcmeDnsProvider.DNSMadeEasy]: AppConnection.DNSMadeEasy,
  [AcmeDnsProvider.AzureDNS]: AppConnection.AzureDNS,
  [AcmeDnsProvider.PowerDns]: AppConnection.PowerDns,
  [AcmeDnsProvider.GcpCloudDns]: AppConnection.GCP,
  [AcmeDnsProvider.UltraDNS]: AppConnection.UltraDNS,
  [AcmeDnsProvider.Rfc2136]: AppConnection.Rfc2136
};

export const CA_TYPE_CAPABILITIES_MAP: Record<CaType, CaCapability[]> = {
  [CaType.INTERNAL]: [
    CaCapability.ISSUE_CERTIFICATES,
    CaCapability.REVOKE_CERTIFICATES,
    CaCapability.RENEW_CERTIFICATES,
    CaCapability.CUSTOM_EXTENSIONS
  ],
  [CaType.ACME]: [
    CaCapability.ISSUE_CERTIFICATES,
    CaCapability.REVOKE_CERTIFICATES,
    CaCapability.RENEW_CERTIFICATES
  ],
  [CaType.AZURE_AD_CS]: [CaCapability.ISSUE_CERTIFICATES, CaCapability.RENEW_CERTIFICATES],
  [CaType.ADCS]: [
    CaCapability.ISSUE_CERTIFICATES,
    CaCapability.REVOKE_CERTIFICATES,
    CaCapability.RENEW_CERTIFICATES,
    CaCapability.CUSTOM_EXTENSIONS
  ],
  [CaType.AWS_PCA]: [
    CaCapability.ISSUE_CERTIFICATES,
    CaCapability.REVOKE_CERTIFICATES,
    CaCapability.RENEW_CERTIFICATES,
    CaCapability.CUSTOM_EXTENSIONS
  ],
  [CaType.DIGICERT]: [
    CaCapability.ISSUE_CERTIFICATES,
    CaCapability.REVOKE_CERTIFICATES,
    CaCapability.RENEW_CERTIFICATES,
    CaCapability.REISSUE_CERTIFICATES
  ],
  [CaType.AWS_ACM_PUBLIC_CA]: [
    CaCapability.ISSUE_CERTIFICATES,
    CaCapability.REVOKE_CERTIFICATES,
    CaCapability.RENEW_CERTIFICATES
  ],
  [CaType.VENAFI_TPP]: [CaCapability.ISSUE_CERTIFICATES, CaCapability.RENEW_CERTIFICATES],
  [CaType.GODADDY]: [
    CaCapability.ISSUE_CERTIFICATES,
    CaCapability.REVOKE_CERTIFICATES,
    CaCapability.RENEW_CERTIFICATES
  ],
  [CaType.GCP_CAS]: [
    CaCapability.ISSUE_CERTIFICATES,
    CaCapability.REVOKE_CERTIFICATES,
    CaCapability.RENEW_CERTIFICATES
  ],
  [CaType.ZEROSSL]: [
    CaCapability.ISSUE_CERTIFICATES,
    CaCapability.REVOKE_CERTIFICATES,
    CaCapability.RENEW_CERTIFICATES
  ]
};

export const EXTERNAL_CA_TYPE_NAME_MAP: Record<string, string> = {
  [CaType.ACME]: "ACME",
  [CaType.AZURE_AD_CS]: "Azure ADCS (Web Enrollment)",
  [CaType.ADCS]: "Microsoft ADCS",
  [CaType.AWS_PCA]: "AWS Private CA (PCA)",
  [CaType.DIGICERT]: "DigiCert CertCentral",
  [CaType.AWS_ACM_PUBLIC_CA]: "AWS ACM Public CA",
  [CaType.VENAFI_TPP]: "Venafi TPP",
  [CaType.GODADDY]: "GoDaddy",
  [CaType.GCP_CAS]: "Google Cloud CA Service",
  [CaType.ZEROSSL]: "ZeroSSL"
};

export const GCP_CAS_TIER_NAME_MAP: Record<GcpCasTier, string> = {
  [GcpCasTier.Enterprise]: "Enterprise",
  [GcpCasTier.DevOps]: "DevOps"
};

export const GCP_CAS_CA_POOL_NAME_FORMAT = "projects/{project}/locations/{location}/caPools/{pool}";
export const GCP_CAS_CA_POOL_NAME_PLACEHOLDER =
  "projects/my-project/locations/us-central1/caPools/my-pool";
// Mirrors GCP_CAS_POOL_NAME_PATTERN in the backend's gcp-cas validators; update both.
export const GCP_CAS_CA_POOL_NAME_REGEX =
  /^projects\/(?:[a-z][a-z0-9-]{4,28}[a-z0-9]|[0-9]{1,20})\/locations\/[a-z][a-z0-9-]{0,61}[a-z0-9]\/caPools\/[a-zA-Z0-9_-]{1,63}$/;

/**
 * Check if a certificate authority type supports a specific capability
 */
export const caSupportsCapability = (caType: CaType, capability: CaCapability): boolean => {
  const capabilities = CA_TYPE_CAPABILITIES_MAP[caType] || [];
  return capabilities.includes(capability);
};

export const CA_CANNOT_REVOKE_REASON = "Its certificate authority cannot revoke certificates";

export const getCaRevokeBlockedReason = (ca: TUnifiedCertificateAuthority): string | undefined => {
  if (!caSupportsCapability(ca.type, CaCapability.REVOKE_CERTIFICATES))
    return CA_CANNOT_REVOKE_REASON;
  // A DevOps tier CA pool keeps no record of the certificates it issues, so Google can't revoke them
  if (ca.type === CaType.GCP_CAS && ca.configuration.tier === GcpCasTier.DevOps)
    return "Google Cloud CA Service can't revoke certificates issued from a DevOps tier pool";
  return undefined;
};

export const getCaStatusBadgeVariant = (status: CaStatus) => {
  switch (status) {
    case CaStatus.ACTIVE:
      return "success";
    case CaStatus.DISABLED:
      return "danger";
    default:
      return "warning";
  }
};
