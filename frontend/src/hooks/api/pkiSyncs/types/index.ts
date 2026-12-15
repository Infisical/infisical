import { PkiSync, PkiSyncExportFormat, WindowsCertificateStoreName } from "@app/hooks/api/pkiSyncs";

import { TAwsCertificateManagerPkiSync } from "./aws-certificate-manager-sync";
import { TAwsElasticLoadBalancerPkiSync } from "./aws-elastic-load-balancer-sync";
import { TAwsSecretsManagerPkiSync } from "./aws-secrets-manager-sync";
import { TAzureKeyVaultPkiSync } from "./azure-key-vault-sync";
import { TChefPkiSync } from "./chef-sync";
import {
  CloudflareBundleMethod,
  TCloudflareCustomCertificatePkiSync
} from "./cloudflare-custom-certificate-sync";
import { TPkiSyncFilters } from "./common";
import { TF5BigIpPkiSync } from "./f5-big-ip-sync";
import {
  GcpCertificateManagerScope,
  TGcpCertificateManagerPkiSync,
  TGcpLabel
} from "./gcp-certificate-manager-sync";
import { TImpervaPkiSync } from "./imperva-sync";
import { TKempLoadMasterPkiSync } from "./kemp-loadmaster-sync";
import { TLinuxServerPkiSync } from "./linux-server-sync";
import { TNetScalerPkiSync } from "./netscaler-sync";
import { TNutanixPrismCentralPkiSync } from "./nutanix-prism-central-sync";
import {
  TPaloAltoNetworksPkiSync,
  TPaloAltoNetworksSslTlsProfilePkiSync
} from "./palo-alto-networks-sync";
import { TWindowsCertificateStorePkiSync } from "./windows-certificate-store-sync";
import { TWindowsServerPkiSync } from "./windows-server-sync";

export type TPkiSyncOption = {
  name: string;
  destination: PkiSync;
  canImportCertificates: boolean;
  canRemoveCertificates: boolean;
  canRunPostSyncCommand?: boolean;
  canRunHealthCheckCommand?: boolean;
  maxCertificates?: number;
  enterprise?: boolean;
  defaultCertificateNameSchema?: string;
  forbiddenCharacters?: string;
  allowedCharacterPattern?: string;
  maxCertificateNameLength?: number;
  minCertificateNameLength?: number;
  unsupportedExportFormats?: PkiSyncExportFormat[];
};

export type TPkiSync =
  | TAzureKeyVaultPkiSync
  | TAwsCertificateManagerPkiSync
  | TAwsSecretsManagerPkiSync
  | TAwsElasticLoadBalancerPkiSync
  | TChefPkiSync
  | TCloudflareCustomCertificatePkiSync
  | TGcpCertificateManagerPkiSync
  | TNetScalerPkiSync
  | TPaloAltoNetworksPkiSync
  | TPaloAltoNetworksSslTlsProfilePkiSync
  | TF5BigIpPkiSync
  | TKempLoadMasterPkiSync
  | TImpervaPkiSync
  | TLinuxServerPkiSync
  | TWindowsServerPkiSync
  | TWindowsCertificateStorePkiSync
  | TNutanixPrismCentralPkiSync;

export type TListPkiSyncs = { pkiSyncs: TPkiSync[] };

export type TListPkiSyncOptions = { pkiSyncOptions: TPkiSyncOption[] };

type TCreatePkiSyncDTOBase = {
  name: string;
  description?: string;
  connectionId: string;
  syncOptions: {
    canImportCertificates: boolean;
    canRemoveCertificates: boolean;
    certificateNamePrefix?: string;
    certificateNameSchema?: string;
    preserveArn?: boolean;
    enableVersioning?: boolean;
    preserveItemOnRenewal?: boolean;
    updateExistingCertificates?: boolean;
    preserveSecretOnRenewal?: boolean;
    includeRootCa?: boolean;
    caCertificateNameSchema?: string;
    exportFormat?: PkiSyncExportFormat;
    includePrivateKey?: boolean;
    bundleMethod?: CloudflareBundleMethod;
    fieldMappings?: {
      certificate: string;
      privateKey: string;
      certificateChain: string;
      caCertificate: string;
    };
    labels?: TGcpLabel[];
  };
  credentials?: {
    exportPassword?: string;
  };
  isAutoSyncEnabled: boolean;
  subscriberId?: string | null;
  filters?: TPkiSyncFilters | null;
  projectId: string;
  applicationId?: string;
};

export type TCreatePkiSyncDTO = TCreatePkiSyncDTOBase & {
  destination: PkiSync;
  destinationConfig: {
    vaultBaseUrl?: string;
    region?: string;
    dataBagName?: string;
    loadBalancerArn?: string;
    listeners?: Array<{
      listenerArn: string;
      port?: number;
      protocol?: string;
    }>;
    zoneId?: string;
    vserverName?: string;
    template?: string;
    sslTlsServiceProfileName?: string;
    sslTlsServiceProfileVsys?: string;
    pushToDevices?: boolean;
    virtualServiceId?: string;
    partition?: string;
    profileType?: string;
    profileName?: string;
    createProfileIfMissing?: boolean;
    parentProfile?: string;
    clusterId?: string;
    clusterName?: string;
    siteId?: string;
    siteName?: string;
    destinationPath?: string;
    store?: WindowsCertificateStoreName;
    gcpProjectId?: string;
    location?: string;
    scope?: GcpCertificateManagerScope;
    certificateMapBinding?: {
      certificateMap: string;
      hostname?: string;
    };
  };
};

export type TPkiSyncRemovalOptions = Record<string, unknown>;

export type TUpdatePkiSyncDTO = Partial<Omit<TCreatePkiSyncDTO, "projectId">> & {
  syncId: string;
  projectId: string;
  removalOptions?: TPkiSyncRemovalOptions;
};

export type TDeletePkiSyncDTO = {
  syncId: string;
  projectId: string;
  destination: PkiSync;
};

export type TTriggerPkiSyncSyncCertificatesDTO = {
  syncId: string;
  destination: PkiSync;
  projectId: string;
};

export type TTriggerPkiSyncImportCertificatesDTO = {
  syncId: string;
  destination: PkiSync;
  projectId: string;
};

export type TTriggerPkiSyncRemoveCertificatesDTO = {
  syncId: string;
  destination: PkiSync;
  projectId: string;
  removalOptions?: TPkiSyncRemovalOptions;
};

export * from "./aws-certificate-manager-sync";
export * from "./aws-elastic-load-balancer-sync";
export * from "./aws-secrets-manager-sync";
export * from "./azure-key-vault-sync";
export * from "./chef-sync";
export * from "./cloudflare-custom-certificate-sync";
export * from "./common";
export * from "./f5-big-ip-sync";
export * from "./gcp-certificate-manager-sync";
export * from "./imperva-sync";
export * from "./kemp-loadmaster-sync";
export * from "./linux-server-sync";
export * from "./netscaler-sync";
export * from "./nutanix-prism-central-sync";
export * from "./palo-alto-networks-sync";
export * from "./windows-certificate-store-sync";
export * from "./windows-server-sync";
