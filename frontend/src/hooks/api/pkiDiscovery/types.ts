export enum PkiDiscoveryType {
  Network = "network",
  LinuxServer = "linux-server",
  WindowsServer = "windows-server",
  Kubernetes = "kubernetes",
  AwsAcm = "aws-acm"
}

export enum WindowsCertificateStore {
  Personal = "My",
  WebHosting = "WebHosting",
  RemoteDesktop = "Remote Desktop",
  IntermediateCertificationAuthorities = "CA",
  TrustedRootCertificationAuthorities = "Root"
}

export const WindowsCertificateStoreLabels: Record<WindowsCertificateStore, string> = {
  [WindowsCertificateStore.Personal]: "Personal",
  [WindowsCertificateStore.WebHosting]: "Web Hosting",
  [WindowsCertificateStore.RemoteDesktop]: "Remote Desktop",
  [WindowsCertificateStore.IntermediateCertificationAuthorities]:
    "Intermediate Certification Authorities",
  [WindowsCertificateStore.TrustedRootCertificationAuthorities]:
    "Trusted Root Certification Authorities"
};

export enum PkiKeystoreStatus {
  Locked = "locked",
  Readable = "readable",
  PasswordFailed = "password_failed"
}

export enum PkiCertificateFileFormat {
  Pem = "pem",
  Der = "der",
  Pkcs7 = "pkcs7",
  Pkcs12 = "pkcs12",
  Jks = "jks",
  Jceks = "jceks"
}

export const PkiCertificateFileFormatLabels: Record<PkiCertificateFileFormat, string> = {
  [PkiCertificateFileFormat.Pem]: "PEM",
  [PkiCertificateFileFormat.Der]: "DER",
  [PkiCertificateFileFormat.Pkcs7]: "PKCS#7",
  [PkiCertificateFileFormat.Pkcs12]: "PKCS#12",
  [PkiCertificateFileFormat.Jks]: "JKS",
  [PkiCertificateFileFormat.Jceks]: "JCEKS"
};

export enum PkiDiscoveryScanStatus {
  Pending = "pending",
  Running = "running",
  Completed = "completed",
  Failed = "failed"
}

// Ignored: the region was read, but the job changed mid-scan, so its results weren't saved.
export enum PkiDiscoveryScannedTargetStatus {
  Complete = "complete",
  Partial = "partial",
  Failed = "failed",
  Ignored = "ignored"
}

export enum PkiInstallationLocationType {
  Network = "network",
  Filesystem = "filesystem",
  Keystore = "keystore",
  OsStore = "os_store",
  KubernetesSecret = "kubernetes_secret",
  Cloud = "cloud"
}

export enum PkiCloudLocationKind {
  AwsAcmCertificate = "aws-acm-certificate",
  AwsResource = "aws-resource"
}

export enum PkiInstallationType {
  Server = "server",
  LoadBalancer = "load_balancer",
  Cdn = "cdn",
  Hsm = "hsm",
  Container = "container",
  Unknown = "unknown"
}

export type TPkiDiscoveryTargetConfig = {
  ipRanges?: string[];
  domains?: string[];
  ports?: string; // Port specification: "443", "443, 8443", "8000-8100", or empty for auto-detect
  connectionIds?: string[];
  searchFolderPaths?: string[];
  skipFolderPaths?: string[];
  maxFolderDepth?: number;
  maxFileSizeKb?: number;
  certificateStores?: WindowsCertificateStore[];
  importStandaloneCaCertificates?: boolean;
  namespaces?: string[];
  regions?: string[];
};

export type TAwsAcmTargetConfig = { connectionIds: string[]; regions: string[] };

export type TPkiDiscovery = {
  id: string;
  projectId: string;
  name: string;
  description: string | null;
  discoveryType: PkiDiscoveryType;
  targetConfig: TPkiDiscoveryTargetConfig;
  isAutoScanEnabled: boolean;
  scanIntervalDays: number | null;
  gatewayId: string | null;
  gatewayPoolId: string | null;
  gatewayName: string | null;
  gatewayPoolName: string | null;
  isActive: boolean;
  lastScanStatus: PkiDiscoveryScanStatus | null;
  lastScanJobId: string | null;
  lastScanMessage: string | null;
  lastScannedAt: string | null;
  certificatesFound: number;
  installationsFound: number;
  createdAt: string;
  updatedAt: string;
  /** Changes only when an editable field changes, so a scan running never makes an open edit stale. */
  editVersion: string;
  /** Another discovery job's scan is Pending or Running, which refuses a manual scan of this one. */
  otherScanInFlight: boolean;
  /** This job's own scan is Pending or Running, read from the primary. Pods of the previous release don't send it. */
  scanInFlight?: boolean;
  /** Seconds until the server accepts a manual scan, or null when there's no wait. */
  manualScanAvailableInSeconds: number | null;
  /** manualScanAvailableInSeconds as a time on this browser's clock. Set when the response arrives, never sent. */
  manualScanAvailableAt?: number | null;
  linkedInstallationsCount?: number;
  /** On list, get and update responses. Pods of the previous release leave it out of the update response. */
  connections?: { id: string; name: string }[];
};

export type TPkiInstallation = {
  id: string;
  projectId: string;
  locationType: PkiInstallationLocationType;
  locationDetails: {
    ipAddress?: string;
    fqdn?: string; // Fully qualified domain name (for domain-based installations)
    port?: number;
    hostIdentifier?: string;
    filePath?: string;
    gatewayName?: string;
    hostname?: string;
    format?: PkiCertificateFileFormat;
    storeLocation?: string;
    storeName?: WindowsCertificateStore;
    thumbprint?: string;
    hasPrivateKey?: boolean;
    clusterId?: string;
    clusterName?: string;
    namespace?: string;
    secretName?: string;
    kind?: PkiCloudLocationKind;
    /** Whether any AWS resource uses the certificate. Only an ACM certificate's own row has it. */
    inUse?: boolean;
    accountId?: string;
    region?: string;
    arn?: string;
    awsService?: string;
  };
  locationFingerprint: string;
  name: string | null;
  type: PkiInstallationType;
  metadata: {
    keystoreStatus?: PkiKeystoreStatus;
    lastCheckedAt?: string;
    lastError?: string;
  } | null;
  hasKeystorePassword?: boolean;
  /** Only on the response to a password save. False when the password is saved but no rescan will follow. */
  isRescanQueued?: boolean;
  connection?: { id: string; name: string } | null;
  lastSeenAt: string;
  createdAt: string;
  updatedAt: string;
  certificates?: TPkiInstallationCert[];
  certificatesCount?: number;
  /** On list responses: at most 10, certificatesCount is the total. Pods of the previous release send only primaryCertName. */
  certificateNames?: string[];
  primaryCertName?: string | null;
  discoveryName?: string | null;
};

export type TPkiInstallationCert = {
  id: string;
  installationId: string;
  certificateId: string;
  firstSeenAt: string;
  lastSeenAt: string;
  createdAt: string;
  updatedAt: string;
  commonName?: string | null;
  serialNumber?: string | null;
  notBefore?: string | null;
  notAfter?: string | null;
  status?: string | null;
  deletedAt?: string | null;
  friendlyName?: string | null;
  fingerprintSha256?: string | null;
};

// One account and region an AWS Certificate Manager scan covered. accountId is null when the connection failed before
// its account was known. readBy names the connection whose read of the same account and region this one reused.
export type TPkiDiscoveryScannedTarget = {
  connectionName: string;
  accountId: string | null;
  region: string;
  status: PkiDiscoveryScannedTargetStatus;
  readBy?: string | null;
};

export type TPkiDiscoveryScan = {
  id: string;
  discoveryConfigId: string;
  startedAt: string;
  completedAt: string | null;
  status: PkiDiscoveryScanStatus;
  /** Every target of the scan, including the ones that couldn't be read completely. */
  targetsScannedCount: number;
  /** AWS regions, host connections or network endpoints that weren't read and saved completely. Pods of the previous release don't send it. */
  targetsFailedCount?: number;
  certificatesFoundCount: number;
  installationsFoundCount: number;
  installationsRemovedCount: number;
  errorMessage: string | null;
  // Null for scan types that don't record their targets, and for scans from before targets were recorded.
  // At most 50 of the scan's targets, failed and partial ones first; targetsScannedCount is the total.
  scannedTargets?: TPkiDiscoveryScannedTarget[] | null;
  createdAt: string;
  updatedAt: string;
};

export type TPkiDiscoveryScanState = {
  /** Jobs whose scan is Pending or Running. */
  inFlightDiscoveryIds: string[];
  /** The ones among them whose scan is Running. */
  runningDiscoveryIds: string[];
  /** Changes whenever a scan of any job records its outcome. Only compared, never read. */
  lastFinishedScan: string | null;
};

export type TPkiInstallationRescanState = {
  isRescanInFlight: boolean;
  lastCheckedAt: string | null;
};

/** Why a followed rescan has no result to show: it is still going after two minutes, or it ended without saving one. */
export type TPkiRescanNoResultReason = "unfinished" | "stopped";

// Request/Response types
export type TListPkiDiscoveriesDTO = {
  projectId: string;
  offset?: number;
  limit?: number;
  search?: string;
};

export type TListPkiDiscoveriesResponse = {
  discoveries: TPkiDiscovery[];
  totalCount: number;
};

export type TGetPkiDiscoveryDTO = {
  discoveryId: string;
  /** The page waits for it, because the scan state is read first. */
  projectId: string;
};

export type TCreatePkiDiscoveryDTO = {
  projectId: string;
  name: string;
  description?: string;
  discoveryType?: PkiDiscoveryType;
  targetConfig: TPkiDiscoveryTargetConfig;
  isAutoScanEnabled?: boolean;
  scanIntervalDays?: number;
  gatewayId?: string;
  gatewayPoolId?: string;
};

export type TUpdatePkiDiscoveryDTO = {
  discoveryId: string;
  name?: string;
  description?: string | null;
  targetConfig?: TPkiDiscoveryTargetConfig;
  isAutoScanEnabled?: boolean;
  scanIntervalDays?: number | null;
  gatewayId?: string | null;
  gatewayPoolId?: string | null;
  isActive?: boolean;
  /** The editVersion the edit started from; the server refuses the save with a 409 when the job changed since. */
  expectedEditVersion?: string;
};

export type TDeletePkiDiscoveryDTO = {
  discoveryId: string;
};

export type TTriggerPkiDiscoveryScanDTO = {
  discoveryId: string;
};

export type TTriggerPkiDiscoveryScanResponse = {
  message: string;
};

export type TGetLatestScanDTO = {
  discoveryId: string;
};

export type TGetScanHistoryDTO = {
  discoveryId: string;
  offset?: number;
  limit?: number;
};

export type TGetScanHistoryResponse = {
  scans: TPkiDiscoveryScan[];
  totalCount: number;
};

// Installation types
export type TListPkiInstallationsDTO = {
  projectId: string;
  discoveryId?: string;
  certificateId?: string;
  offset?: number;
  limit?: number;
  search?: string;
};

export type TListPkiInstallationsResponse = {
  installations: TPkiInstallation[];
  totalCount: number;
};

export type TGetPkiInstallationDTO = {
  installationId: string;
};

export type TUpdatePkiInstallationDTO = {
  installationId: string;
  name?: string;
  keystorePassword?: string;
};

export type TDeletePkiInstallationDTO = {
  installationId: string;
};
