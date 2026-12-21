import { AppConnectionProvider } from "@app/domains/platform/app-connections/ce/module";

import { PkiSync } from "./pki-sync-enums";
import { HostCommandVariable } from "./pki-sync-host-command-fns";
import { WINDOWS_CERTIFICATE_STORE_UNAVAILABLE_HOST_COMMAND_VARIABLES } from "./windows-certificate-store/windows-certificate-store-pki-sync-constants";

export const PKI_SYNC_NAME_MAP: Record<PkiSync, string> = {
  [PkiSync.AzureKeyVault]: "Azure Key Vault",
  [PkiSync.AwsCertificateManager]: "AWS Certificate Manager",
  [PkiSync.AwsSecretsManager]: "AWS Secrets Manager",
  [PkiSync.AwsElasticLoadBalancer]: "AWS Elastic Load Balancer",
  [PkiSync.Chef]: "Chef",
  [PkiSync.GcpCertificateManager]: "GCP Certificate Manager",
  [PkiSync.CloudflareCustomCertificate]: "Cloudflare Custom SSL Certificate",
  [PkiSync.NetScaler]: "NetScaler",
  [PkiSync.PaloAltoNetworks]: "Palo Alto Networks",
  [PkiSync.PaloAltoNetworksSslTlsProfile]: "Palo Alto Networks SSL/TLS Profile",
  [PkiSync.F5BigIp]: "F5 BIG-IP",
  [PkiSync.KempLoadMaster]: "Kemp LoadMaster",
  [PkiSync.Imperva]: "Imperva",
  [PkiSync.LinuxServer]: "Linux Server",
  [PkiSync.WindowsServer]: "Windows Server",
  [PkiSync.WindowsCertificateStore]: "Windows Server Certificate Store",
  [PkiSync.NutanixPrismCentral]: "Nutanix Prism Central"
};

export const PKI_SYNC_COMPOSITE_KEY_SUPPORT_MAP: Record<PkiSync, boolean> = {
  [PkiSync.AzureKeyVault]: false,
  [PkiSync.AwsCertificateManager]: false,
  [PkiSync.AwsSecretsManager]: true,
  [PkiSync.AwsElasticLoadBalancer]: false,
  [PkiSync.Chef]: true,
  [PkiSync.GcpCertificateManager]: false,
  [PkiSync.CloudflareCustomCertificate]: false,
  [PkiSync.NetScaler]: false,
  [PkiSync.PaloAltoNetworks]: false,
  [PkiSync.PaloAltoNetworksSslTlsProfile]: false,
  [PkiSync.F5BigIp]: false,
  [PkiSync.KempLoadMaster]: false,
  [PkiSync.Imperva]: false,
  [PkiSync.LinuxServer]: true,
  [PkiSync.WindowsServer]: true,
  [PkiSync.WindowsCertificateStore]: false,
  [PkiSync.NutanixPrismCentral]: false
};

export const PKI_SYNC_CONNECTION_MAP: Record<PkiSync, AppConnectionProvider> = {
  [PkiSync.AzureKeyVault]: AppConnectionProvider.AzureKeyVault,
  [PkiSync.AwsCertificateManager]: AppConnectionProvider.AWS,
  [PkiSync.AwsSecretsManager]: AppConnectionProvider.AWS,
  [PkiSync.AwsElasticLoadBalancer]: AppConnectionProvider.AWS,
  [PkiSync.Chef]: AppConnectionProvider.Chef,
  [PkiSync.GcpCertificateManager]: AppConnectionProvider.GCP,
  [PkiSync.CloudflareCustomCertificate]: AppConnectionProvider.Cloudflare,
  [PkiSync.NetScaler]: AppConnectionProvider.NetScaler,
  [PkiSync.PaloAltoNetworks]: AppConnectionProvider.PaloAltoNetworks,
  [PkiSync.PaloAltoNetworksSslTlsProfile]: AppConnectionProvider.PaloAltoNetworks,
  [PkiSync.F5BigIp]: AppConnectionProvider.F5BigIp,
  [PkiSync.KempLoadMaster]: AppConnectionProvider.KempLoadMaster,
  [PkiSync.Imperva]: AppConnectionProvider.Imperva,
  [PkiSync.LinuxServer]: AppConnectionProvider.SSH,
  [PkiSync.WindowsServer]: AppConnectionProvider.WinRM,
  [PkiSync.WindowsCertificateStore]: AppConnectionProvider.WinRM,
  [PkiSync.NutanixPrismCentral]: AppConnectionProvider.NutanixPrismCentral
};

const PKI_SYNC_ADDITIONAL_CONNECTION_MAP: Partial<Record<PkiSync, AppConnectionProvider[]>> = {
  [PkiSync.LinuxServer]: [AppConnectionProvider.LDAP],
  [PkiSync.WindowsServer]: [AppConnectionProvider.LDAP],
  [PkiSync.WindowsCertificateStore]: [AppConnectionProvider.LDAP]
};

export const getPkiSyncConnectionApps = (destination: PkiSync): AppConnectionProvider[] => [
  PKI_SYNC_CONNECTION_MAP[destination],
  ...(PKI_SYNC_ADDITIONAL_CONNECTION_MAP[destination] ?? [])
];

// Host command variables a destination's command schema rejects, so no message offers them.
const UNAVAILABLE_HOST_COMMAND_VARIABLES: Partial<Record<PkiSync, HostCommandVariable[]>> = {
  [PkiSync.WindowsCertificateStore]: WINDOWS_CERTIFICATE_STORE_UNAVAILABLE_HOST_COMMAND_VARIABLES
};

export const isHostCommandVariableAvailable = (destination: PkiSync, variable: HostCommandVariable): boolean =>
  !UNAVAILABLE_HOST_COMMAND_VARIABLES[destination]?.includes(variable);
