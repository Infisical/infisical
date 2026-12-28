import { AppConnectionProvider } from "@app/domains/platform/app-connections/ce/module";

// What Certificate Manager projects offer in the connection picker: CAs, DNS, sync and discovery targets.
export const CERT_MANAGER_CONNECTION_PROVIDERS: readonly AppConnectionProvider[] = [
  AppConnectionProvider.AWS,
  AppConnectionProvider.GCP,
  AppConnectionProvider.Cloudflare,
  AppConnectionProvider.AzureADCS,
  AppConnectionProvider.ADCS,
  AppConnectionProvider.AzureKeyVault,
  AppConnectionProvider.Chef,
  AppConnectionProvider.DNSMadeEasy,
  AppConnectionProvider.UltraDNS,
  AppConnectionProvider.AzureDNS,
  AppConnectionProvider.PowerDns,
  AppConnectionProvider.Rfc2136,
  AppConnectionProvider.Venafi,
  AppConnectionProvider.VenafiTpp,
  AppConnectionProvider.NetScaler,
  AppConnectionProvider.PaloAltoNetworks,
  AppConnectionProvider.KempLoadMaster,
  AppConnectionProvider.Imperva,
  AppConnectionProvider.DigiCert,
  AppConnectionProvider.F5BigIp,
  AppConnectionProvider.GoDaddy,
  AppConnectionProvider.ZeroSSL,
  AppConnectionProvider.SSH,
  AppConnectionProvider.WinRM,
  AppConnectionProvider.LDAP,
  AppConnectionProvider.NutanixPrismCentral,
  AppConnectionProvider.MicrosoftIntune,
  AppConnectionProvider.Kubernetes
];
