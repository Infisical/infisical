export enum PkiSync {
  AzureKeyVault = "azure-key-vault",
  AwsCertificateManager = "aws-certificate-manager",
  AwsSecretsManager = "aws-secrets-manager",
  AwsElasticLoadBalancer = "aws-elastic-load-balancer",
  Chef = "chef",
  GcpCertificateManager = "gcp-certificate-manager",
  CloudflareCustomCertificate = "cloudflare-custom-certificate",
  NetScaler = "netscaler",
  PaloAltoNetworks = "palo-alto-networks",
  PaloAltoNetworksSslTlsProfile = "palo-alto-networks-ssl-tls-profile",
  F5BigIp = "f5-big-ip",
  KempLoadMaster = "kemp-loadmaster",
  Imperva = "imperva",
  LinuxServer = "linux-server",
  WindowsServer = "windows-server",
  WindowsCertificateStore = "windows-certificate-store",
  NutanixPrismCentral = "nutanix-prism-central"
}

export enum WindowsCertificateStoreName {
  My = "My",
  WebHosting = "WebHosting"
}

export enum PkiSyncExportFormat {
  Pem = "pem",
  Pkcs12 = "pkcs12",
  Jks = "jks"
}

export const PKI_SYNC_EXPORT_FORMAT_LABELS: Record<PkiSyncExportFormat, string> = {
  [PkiSyncExportFormat.Pem]: "PEM",
  [PkiSyncExportFormat.Pkcs12]: "PKCS#12 (.pfx)",
  [PkiSyncExportFormat.Jks]: "Java KeyStore (.jks)"
};

export const isKeystoreExportFormat = (format?: PkiSyncExportFormat) =>
  format === PkiSyncExportFormat.Pkcs12 || format === PkiSyncExportFormat.Jks;

export enum PemCertificateExtension {
  Pem = "pem",
  Crt = "crt"
}

export enum HostCommandVariable {
  CertificatePath = "certificatePath",
  CertificateDirectory = "certificateDirectory",
  CertificateFiles = "certificateFiles",
  CommonName = "commonName",
  ExportPassword = "exportPassword",
  Pkcs12Password = "pkcs12Password",
  Thumbprint = "thumbprint"
}

export enum WindowsFileAccess {
  Read = "read",
  Modify = "modify",
  FullControl = "full-control"
}

export enum PkiSyncStatus {
  Pending = "pending",
  Running = "running",
  Succeeded = "succeeded",
  Failed = "failed"
}

export enum CertificateSyncStatus {
  Pending = "pending",
  Running = "running",
  Succeeded = "succeeded",
  Failed = "failed"
}
