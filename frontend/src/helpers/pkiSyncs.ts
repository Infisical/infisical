import { AppConnection } from "@app/hooks/api/appConnections";
import {
  HostCommandVariable,
  isKeystoreExportFormat,
  PkiSync,
  PkiSyncExportFormat,
  PkiSyncStatus
} from "@app/hooks/api/pkiSyncs";
import { PKI_SYNC_EXPORT_FORMAT_LABELS } from "@app/hooks/api/pkiSyncs/enums";
import {
  CLOUDFLARE_BUNDLE_METHOD_AUTOMATIC_LABEL,
  CLOUDFLARE_BUNDLE_METHOD_LABELS
} from "@app/hooks/api/pkiSyncs/types/cloudflare-custom-certificate-sync";

export const PKI_SYNC_MAP: Record<
  PkiSync,
  {
    name: string;
    image: string;
    category: string;
    description: string;
  }
> = {
  [PkiSync.AzureKeyVault]: {
    name: "Azure Key Vault",
    image: "Microsoft Azure.png",
    category: "Azure",
    description: "Sync certificates to Azure Key Vault."
  },
  [PkiSync.AwsCertificateManager]: {
    name: "AWS Certificate Manager",
    image: "Amazon Web Services.png",
    category: "AWS",
    description: "Sync certificates to AWS Certificate Manager (ACM)."
  },
  [PkiSync.AwsSecretsManager]: {
    name: "AWS Secrets Manager",
    image: "Amazon Web Services.png",
    category: "AWS",
    description: "Sync certificates to AWS Secrets Manager."
  },
  [PkiSync.AwsElasticLoadBalancer]: {
    name: "AWS Elastic Load Balancer",
    image: "Amazon Web Services.png",
    category: "AWS",
    description: "Bind certificates to AWS Elastic Load Balancer listeners."
  },
  [PkiSync.Chef]: {
    name: "Chef",
    image: "Chef.png",
    category: "Infrastructure",
    description: "Sync certificates to a Chef data bag."
  },
  [PkiSync.GcpCertificateManager]: {
    name: "GCP Certificate Manager",
    image: "Google Cloud Platform.png",
    category: "GCP",
    description: "Sync certificates to GCP Certificate Manager."
  },
  [PkiSync.CloudflareCustomCertificate]: {
    name: "Cloudflare Custom SSL",
    image: "Cloudflare.png",
    category: "Networking",
    description: "Upload custom SSL certificates to Cloudflare."
  },
  [PkiSync.NetScaler]: {
    name: "NetScaler",
    image: "NetScaler.png",
    category: "Networking",
    description: "Sync certificates to Citrix NetScaler / ADC."
  },
  [PkiSync.PaloAltoNetworks]: {
    name: "Palo Alto Networks",
    image: "Palo Alto Networks.png",
    category: "Networking",
    description: "Push certificates to a Palo Alto Networks firewall or Panorama template."
  },
  [PkiSync.PaloAltoNetworksSslTlsProfile]: {
    name: "Palo Alto Networks SSL/TLS Profile",
    image: "Palo Alto Networks.png",
    category: "Networking",
    description: "Set the certificate of a Palo Alto Networks SSL/TLS service profile."
  },
  [PkiSync.F5BigIp]: {
    name: "F5 BIG-IP",
    image: "F5 BIG-IP.png",
    category: "Networking",
    description: "Sync certificates to F5 BIG-IP."
  },
  [PkiSync.Imperva]: {
    name: "Imperva",
    image: "Imperva.png",
    category: "Networking",
    description: "Sync certificates to Imperva Cloud WAF websites."
  },
  [PkiSync.KempLoadMaster]: {
    name: "Kemp LoadMaster",
    image: "Kemp LoadMaster.png",
    category: "Networking",
    description: "Sync certificates to Kemp LoadMaster."
  },
  [PkiSync.LinuxServer]: {
    name: "Linux Server",
    image: "SSH.png",
    category: "Infrastructure",
    description: "Push certificate files to a Linux server over SSH."
  },
  [PkiSync.WindowsServer]: {
    name: "Windows Server",
    image: "Windows.png",
    category: "Infrastructure",
    description: "Push certificate files to a Windows server over WinRM."
  },
  [PkiSync.WindowsCertificateStore]: {
    name: "Windows Server Certificate Store",
    image: "Windows.png",
    category: "Infrastructure",
    description:
      "Bind certificates to IIS sites, or import them into the Windows certificate store for other services."
  },
  [PkiSync.NutanixPrismCentral]: {
    name: "Nutanix Prism Central",
    image: "Nutanix.png",
    category: "Infrastructure",
    description: "Sync certificates to Nutanix Prism Central."
  }
};

const CERTIFICATE_DISPLAY_NAME_MAX_LENGTH = 34;
const CERTIFICATE_DISPLAY_NAME_FALLBACK = "-";

export const getCertificateDisplayName = (cert: {
  altNames?: string | null;
  commonName?: string | null;
}) => {
  let originalDisplayName = CERTIFICATE_DISPLAY_NAME_FALLBACK;
  if (cert.altNames && cert.altNames.trim()) {
    originalDisplayName = cert.altNames.trim();
  } else if (cert.commonName && cert.commonName.trim()) {
    originalDisplayName = cert.commonName.trim();
  }

  const isTruncated = originalDisplayName.length > CERTIFICATE_DISPLAY_NAME_MAX_LENGTH;
  const displayName = isTruncated
    ? `${originalDisplayName.substring(0, CERTIFICATE_DISPLAY_NAME_MAX_LENGTH)}...`
    : originalDisplayName;

  return { originalDisplayName, displayName, isTruncated };
};

export const truncateCertificateSerialNumber = (serialNumber: string) =>
  serialNumber.length > 8
    ? `${serialNumber.slice(0, 4)}...${serialNumber.slice(-4)}`
    : serialNumber;

export const PKI_SYNC_CONNECTION_MAP: Record<PkiSync, AppConnection> = {
  [PkiSync.AzureKeyVault]: AppConnection.AzureKeyVault,
  [PkiSync.AwsCertificateManager]: AppConnection.AWS,
  [PkiSync.AwsSecretsManager]: AppConnection.AWS,
  [PkiSync.AwsElasticLoadBalancer]: AppConnection.AWS,
  [PkiSync.Chef]: AppConnection.Chef,
  [PkiSync.GcpCertificateManager]: AppConnection.GCP,
  [PkiSync.CloudflareCustomCertificate]: AppConnection.Cloudflare,
  [PkiSync.NetScaler]: AppConnection.NetScaler,
  [PkiSync.PaloAltoNetworks]: AppConnection.PaloAltoNetworks,
  [PkiSync.PaloAltoNetworksSslTlsProfile]: AppConnection.PaloAltoNetworks,
  [PkiSync.F5BigIp]: AppConnection.F5BigIp,
  [PkiSync.KempLoadMaster]: AppConnection.KempLoadMaster,
  [PkiSync.Imperva]: AppConnection.Imperva,
  [PkiSync.LinuxServer]: AppConnection.SSH,
  [PkiSync.WindowsServer]: AppConnection.WinRM,
  [PkiSync.WindowsCertificateStore]: AppConnection.WinRM,
  [PkiSync.NutanixPrismCentral]: AppConnection.NutanixPrismCentral
};

const PKI_SYNC_ADDITIONAL_CONNECTION_MAP: Partial<Record<PkiSync, AppConnection[]>> = {
  [PkiSync.LinuxServer]: [AppConnection.LDAP],
  [PkiSync.WindowsServer]: [AppConnection.LDAP],
  [PkiSync.WindowsCertificateStore]: [AppConnection.LDAP]
};

export const getPkiSyncConnectionApps = (destination: PkiSync): AppConnection[] => [
  PKI_SYNC_CONNECTION_MAP[destination],
  ...(PKI_SYNC_ADDITIONAL_CONNECTION_MAP[destination] ?? [])
];

export const BOOLEAN_SYNC_OPTION_FIELDS = [
  { key: "canRemoveCertificates", label: "Remove certificates from destination" },
  { key: "canImportCertificates", label: "Import Certificates" },
  { key: "includeRootCa", label: "Include Root CA in Chain" },
  { key: "preserveArn", label: "Preserve ARN on Renewal" },
  { key: "enableVersioning", label: "Versioning on Renewal" },
  { key: "preserveSecretOnRenewal", label: "Preserve Secret on Renewal" },
  { key: "preserveItemOnRenewal", label: "Preserve Item on Renewal" },
  { key: "updateExistingCertificates", label: "Update Existing Certificates" },
  { key: "combineCertificateChain", label: "Combine Certificate and Chain" },
  { key: "includeTruststore", label: "Include Truststore" },
  { key: "includePrivateKey", label: "Include Private Key" }
] as const;

export const KEY_VALUE_SYNC_OPTION_FIELDS = [{ key: "labels", label: "Labels" }] as const;

export const PRESERVE_ARN_DESTINATIONS: PkiSync[] = [
  PkiSync.AwsCertificateManager,
  PkiSync.AwsElasticLoadBalancer
];

export const PRESERVE_ITEM_ON_RENEWAL_DESTINATIONS: PkiSync[] = [
  PkiSync.Chef,
  PkiSync.F5BigIp,
  PkiSync.GcpCertificateManager,
  PkiSync.KempLoadMaster,
  PkiSync.NetScaler,
  PkiSync.PaloAltoNetworks,
  PkiSync.PaloAltoNetworksSslTlsProfile
];

// Destinations that name a certificate themselves, so a name schema has nothing to drive.
export const CERTIFICATE_NAME_SCHEMA_UNSUPPORTED_DESTINATIONS: PkiSync[] = [
  PkiSync.NutanixPrismCentral,
  PkiSync.Imperva
];

export const WINDOWS_CERTIFICATE_STORE_LABELS: Record<string, string> = {
  My: "Personal (LocalMachine\\My)",
  WebHosting: "Web Hosting (LocalMachine\\WebHosting)"
};

export const INCLUDE_ROOT_CA_UNSUPPORTED_DESTINATIONS: PkiSync[] = [
  PkiSync.CloudflareCustomCertificate,
  PkiSync.NutanixPrismCentral,
  PkiSync.PaloAltoNetworks,
  PkiSync.PaloAltoNetworksSslTlsProfile,
  PkiSync.WindowsCertificateStore
];

export const PALO_ALTO_NETWORKS_PRIVATE_KEY_NOTE =
  "Palo Alto Networks needs each certificate's private key. Certificates without one, such as those issued from a CSR generated outside Infisical, are skipped.";

export const WINDOWS_CERTIFICATE_STORE_SYNC_OPTIONS_HELP =
  "Choose whether revoked, expired and removed certificates are deleted from the server, whether the private key can be exported and who can read it, how certificates are named in the store, and whether changes sync automatically.";

// Shown beside the IIS Bindings step in every form that edits a Windows Server Certificate Store sync.
export const IIS_BINDINGS_STEP_HELP = {
  subtitle: "Choose the IIS bindings that should serve this certificate.",
  rightDescription:
    "On each renewal, Infisical switches every binding listed here to the new certificate, then checks each one serves it. If one doesn't, the bindings go back to how they were. Bindings not listed here keep their certificate, and removing a binding from this list doesn't change it in IIS. With Remove certificates on, the old certificate is deleted once no SSL certificate entry serves it.\n\nBindings without SNI on one IP address and port share one certificate. List every one of them, or turn on SNI, or the sync stops before changing anything.\n\nA sync with bindings holds one certificate. Leave this empty if IIS doesn't use the certificate, for example for Remote Desktop or SQL Server."
};

export const isPaloAltoNetworksPkiSync = (destination?: PkiSync) =>
  destination === PkiSync.PaloAltoNetworks || destination === PkiSync.PaloAltoNetworksSslTlsProfile;

export const getPaloAltoNetworksProfileLabel = ({
  name,
  vsys
}: {
  name: string;
  vsys?: string | null;
}) => (vsys ? `${name} (${vsys})` : name);

export const VALUE_SYNC_OPTION_FIELDS = [
  { key: "certificateNameSchema", label: "Certificate Name Schema" },
  { key: "caCertificateNameSchema", label: "CA Certificate Name Schema" },
  { key: "exportFormat", label: "Export Format" },
  { key: "bundleMethod", label: "Bundle Method" },
  { key: "pemCertificateExtension", label: "Certificate File Extension" },
  { key: "keystoreAlias", label: "Keystore Alias" },
  { key: "fileMode", label: "File Permissions" },
  { key: "privateKeyFileMode", label: "Private Key Permissions" },
  { key: "owner", label: "Owner" },
  { key: "group", label: "Group" }
] as const;

const SYNC_OPTION_VALUE_LABELS: Record<string, Record<string, string>> = {
  exportFormat: PKI_SYNC_EXPORT_FORMAT_LABELS,
  bundleMethod: CLOUDFLARE_BUNDLE_METHOD_LABELS
};

const UNSET_SYNC_OPTION_LABELS: Partial<Record<PkiSync, Record<string, string>>> = {
  [PkiSync.CloudflareCustomCertificate]: { bundleMethod: CLOUDFLARE_BUNDLE_METHOD_AUTOMATIC_LABEL }
};

export const getSyncOptionDisplayValue = (
  destination: PkiSync,
  key: string,
  value: unknown
): string | null => {
  if (value === undefined || value === null || value === "") {
    return UNSET_SYNC_OPTION_LABELS[destination]?.[key] ?? null;
  }
  return SYNC_OPTION_VALUE_LABELS[key]?.[String(value)] ?? String(value);
};

export const getUnusedExportOptionKeys = (exportFormat?: PkiSyncExportFormat): Set<string> => {
  if (!exportFormat) return new Set();
  return new Set([
    ...(exportFormat === PkiSyncExportFormat.Pem
      ? []
      : ["combineCertificateChain", "pemCertificateExtension"]),
    ...(isKeystoreExportFormat(exportFormat) ? ["includePrivateKey"] : ["keystoreAlias"]),
    ...(exportFormat === PkiSyncExportFormat.Jks ? [] : ["includeTruststore"])
  ]);
};

// Decided by the connection, so a new destination that reaches its host over WinRM gets the WinRM port
// hint and SSL fields without being listed here.
export const isWinRMPkiSync = (destination: PkiSync) =>
  PKI_SYNC_CONNECTION_MAP[destination] === AppConnection.WinRM;

// A Windows Server Certificate Store sync writes no files, so the variables that name files or a keystore
// password have no value (the backend rejects them).
export const getHostCommandVariables = (destination: PkiSync): HostCommandVariable[] | undefined =>
  destination === PkiSync.WindowsCertificateStore
    ? [HostCommandVariable.CommonName, HostCommandVariable.Thumbprint]
    : undefined;

export const POST_SYNC_COMMAND_VARIABLE_DESCRIPTIONS: Record<HostCommandVariable, string> = {
  [HostCommandVariable.CertificatePath]: "Full path of the certificate file delivered this run",
  [HostCommandVariable.CertificateDirectory]: "The destination directory",
  [HostCommandVariable.CertificateFiles]: "Every path written this run, one per line",
  [HostCommandVariable.CommonName]: "The certificate's common name",
  [HostCommandVariable.ExportPassword]: "The PKCS#12 or JKS export password",
  [HostCommandVariable.Pkcs12Password]:
    "The PKCS#12 or JKS export password (older name for exportPassword)",
  [HostCommandVariable.Thumbprint]:
    "The certificate's SHA-1 thumbprint, as Windows shows it, for a service that picks its certificate by thumbprint"
};

export const HEALTH_CHECK_COMMAND_VARIABLE_DESCRIPTIONS: Record<HostCommandVariable, string> = {
  [HostCommandVariable.CertificatePath]: "Full path of the certificate file this run will write",
  [HostCommandVariable.CertificateDirectory]: "The directory the sync is about to write to",
  [HostCommandVariable.CertificateFiles]: "Every path this run will write, one per line",
  [HostCommandVariable.CommonName]: "The certificate's common name",
  [HostCommandVariable.ExportPassword]: "The PKCS#12 or JKS export password",
  [HostCommandVariable.Pkcs12Password]:
    "The PKCS#12 or JKS export password (older name for exportPassword)",
  [HostCommandVariable.Thumbprint]: "The SHA-1 thumbprint of the certificate this run will deliver"
};

const SINGLE_CERTIFICATE_HOST_COMMAND_VARIABLES = [
  HostCommandVariable.CertificatePath,
  HostCommandVariable.CommonName,
  HostCommandVariable.Thumbprint
];

export const buildHostCommandTooltipDescriptions = (
  descriptions: Record<HostCommandVariable, string>
): Record<string, string> =>
  Object.fromEntries(
    Object.values(HostCommandVariable).map((variable) => [
      variable,
      SINGLE_CERTIFICATE_HOST_COMMAND_VARIABLES.includes(variable)
        ? `${descriptions[variable]}. Single-certificate syncs only`
        : descriptions[variable]
    ])
  );

export const getPkiSyncFailureMessage = (
  status: PkiSyncStatus | null | undefined,
  message: string | null | undefined
): string | null => {
  if (status !== PkiSyncStatus.Failed || !message) return null;

  try {
    return JSON.stringify(JSON.parse(message), null, 2);
  } catch {
    return message;
  }
};
