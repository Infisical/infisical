import { AppConnection } from "@app/services/app-connection/app-connection-enums";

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

// Host command variables a destination's command schema rejects, so no message offers them.
const UNAVAILABLE_HOST_COMMAND_VARIABLES: Partial<Record<PkiSync, HostCommandVariable[]>> = {
  [PkiSync.WindowsCertificateStore]: WINDOWS_CERTIFICATE_STORE_UNAVAILABLE_HOST_COMMAND_VARIABLES
};

export const isHostCommandVariableAvailable = (destination: PkiSync, variable: HostCommandVariable): boolean =>
  !UNAVAILABLE_HOST_COMMAND_VARIABLES[destination]?.includes(variable);
