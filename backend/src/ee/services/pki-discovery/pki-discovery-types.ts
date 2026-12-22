import { z } from "zod";

import type { AWSRegion } from "@app/domains/platform/app-connections/ce/module";
import { TActorInput } from "@app/lib/types";

import type {
  AwsAcmTargetConfigSchema,
  KubernetesTargetConfigSchema,
  LinuxServerTargetConfigSchema,
  WindowsServerTargetConfigSchema
} from "./pki-discovery-schemas";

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

export enum HostCertificateFileStatus {
  Ok = "ok",
  Locked = "locked",
  PasswordFailed = "passwordFailed",
  AccessDenied = "accessDenied",
  NotFound = "notFound",
  TooLarge = "tooLarge",
  ParseError = "parseError",
  Unsupported = "unsupported",
  NoCertificates = "noCertificates",
  ReadFailed = "readFailed"
}

export enum HostScanTruncationReason {
  FileList = "fileList",
  MaxFiles = "maxFiles",
  ResponseSize = "responseSize",
  TimeLimit = "timeLimit",
  Incomplete = "incomplete"
}

export enum PkiKeystorePasswordChange {
  Set = "set",
  Cleared = "cleared"
}

export enum HostFileImportAction {
  Skip = "skip",
  Refresh = "refresh",
  Upsert = "upsert"
}

export enum HostCertificateChainKind {
  Leaf = "leaf",
  Ca = "ca"
}

export enum KubernetesScanScopeStatus {
  Ok = "ok",
  Partial = "partial",
  Forbidden = "forbidden",
  Failed = "failed",
  Skipped = "skipped"
}

export enum PkiDiscoveryScanStatus {
  Pending = "pending",
  Running = "running",
  Completed = "completed",
  Failed = "failed",
  Cancelled = "cancelled"
}

export enum PkiInstallationLocationType {
  Network = "network",
  Filesystem = "filesystem",
  Keystore = "keystore",
  OsStore = "os_store",
  KubernetesSecret = "kubernetes_secret",
  Cloud = "cloud"
}

export enum PkiInstallationType {
  Server = "server",
  LoadBalancer = "load_balancer",
  Cdn = "cdn",
  Hsm = "hsm",
  Container = "container",
  Unknown = "unknown"
}

export enum PkiCloudLocationKind {
  AwsAcmCertificate = "aws-acm-certificate",
  AwsResource = "aws-resource"
}

export enum CertificateSource {
  Issued = "issued",
  Discovered = "discovered",
  Imported = "imported"
}

export type TNetworkTargetConfig = {
  ipRanges?: string[];
  domains?: string[];
  ports?: string;
};

export type TLinuxServerTargetConfig = z.infer<typeof LinuxServerTargetConfigSchema>;

export type TWindowsServerTargetConfig = z.infer<typeof WindowsServerTargetConfigSchema>;

export type TKubernetesTargetConfig = z.infer<typeof KubernetesTargetConfigSchema>;

export type TAwsAcmTargetConfig = z.infer<typeof AwsAcmTargetConfigSchema>;

export type TPkiDiscoveryTargetConfig =
  | TNetworkTargetConfig
  | TLinuxServerTargetConfig
  | TWindowsServerTargetConfig
  | TKubernetesTargetConfig
  | TAwsAcmTargetConfig;

export type TPkiInstallationLocationDetails = {
  ipAddress?: string;
  fqdn?: string;
  port?: number;
  hostIdentifier?: string;
  filePath?: string;
  protocol?: string;
  gatewayName?: string;
  hostname?: string;
  connectionId?: string;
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
  accountId?: string;
  region?: AWSRegion;
  arn?: string;
  awsService?: string;
  // Only on an ACM certificate's own row: whether any AWS resource uses it.
  inUse?: boolean;
};

export type TPkiInstallationMetadata = {
  keystoreStatus?: PkiKeystoreStatus;
  lastReadAt?: string;
  lastCheckedAt?: string;
  lastError?: string;
};

export type TCreatePkiDiscoveryDTO = {
  projectId: string;
  name: string;
  description?: string;
  discoveryType?: PkiDiscoveryType;
  targetConfig: TPkiDiscoveryTargetConfig;
  isAutoScanEnabled?: boolean;
  scanIntervalDays?: number;
  gatewayId?: string | null;
  gatewayPoolId?: string | null;
} & TActorInput;

export type TUpdatePkiDiscoveryDTO = {
  discoveryId: string;
  name?: string;
  description?: string;
  targetConfig?: TPkiDiscoveryTargetConfig;
  isAutoScanEnabled?: boolean;
  scanIntervalDays?: number;
  gatewayId?: string | null;
  gatewayPoolId?: string | null;
  isActive?: boolean;
  // The editVersion the editor loaded; a save is refused when the job's editable fields changed since.
  expectedEditVersion?: string;
} & TActorInput;

export type TDeletePkiDiscoveryDTO = {
  discoveryId: string;
} & TActorInput;

export type TGetPkiDiscoveryDTO = {
  discoveryId: string;
} & TActorInput;

export type TListPkiDiscoveriesDTO = {
  projectId: string;
  offset?: number;
  limit?: number;
  search?: string;
} & TActorInput;

export type TGetPkiDiscoveryScanStateDTO = {
  projectId: string;
} & TActorInput;

export type TTriggerPkiDiscoveryScanDTO = {
  discoveryId: string;
} & TActorInput;

export type TGetLatestScanDTO = {
  discoveryId: string;
} & TActorInput;

export type TGetScanHistoryDTO = {
  discoveryId: string;
  offset?: number;
  limit?: number;
} & TActorInput;

export type TListPkiInstallationsDTO = {
  projectId: string;
  discoveryId?: string;
  certificateId?: string;
  offset?: number;
  limit?: number;
  search?: string;
} & TActorInput;

export type TGetPkiInstallationDTO = {
  installationId: string;
} & TActorInput;

export type TUpdatePkiInstallationDTO = {
  installationId: string;
  name?: string;
  keystorePassword?: string | null;
} & TActorInput;

export type TDeletePkiInstallationDTO = {
  installationId: string;
} & TActorInput;

export type TGetPkiInstallationsByCertificateIdDTO = {
  certificateId: string;
} & TActorInput;

export type TScanTarget = {
  host: string;
  port: number;
  isResolved: boolean;
  originalTarget?: string;
  sniHostname?: string;
};

export type TScanCertificateResult = {
  pemChain: string[];
  fingerprint: string;
  fingerprintSha1: string;
  commonName: string;
  altNames?: string;
  notBefore: Date;
  notAfter: Date;
  serialNumber: string;
  subjectOrganization?: string;
  subjectOrganizationalUnit?: string;
  subjectCountry?: string;
  subjectState?: string;
  subjectLocality?: string;
  keyAlgorithm?: string;
  signatureAlgorithm?: string;
  keyUsages?: string[];
  extendedKeyUsages?: string[];
  isCA?: boolean;
  pathLength?: number;
  issuerCommonName?: string;
  issuerOrganization?: string;
};

export enum ScanEndpointFailureReason {
  ConnectionFailed = "connection_failed",
  CertificateParseError = "certificate_parse_error"
}

export type TScanEndpointResult = {
  success: boolean;
  host: string;
  port: number;
  certificates?: TScanCertificateResult[];
  error?: string;
  failureReason?: ScanEndpointFailureReason;
  sniHostname?: string;
};
