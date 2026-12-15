import RE2 from "re2";
import { z, ZodSchema } from "zod";

import { TConnectionAccessService } from "@app/domains/platform/app-connections/ce/module";
import {
  TGatewayConnectionService,
  TGatewayReadService,
  TGatewayRoutingService
} from "@app/domains/platform/gateway/ce/module";
import { TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";
import { TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import { PlanFeature, TLicenseService } from "@app/domains/platform/license/ce/module";
import { TKeyStoreFactory } from "@app/keystore/keystore";
import { isCompositeAlgorithm } from "@app/lib/crypto/pqc";
import { BadRequestError } from "@app/lib/errors";
import { TCertificateSyncDALFactory } from "@app/services/certificate-sync/certificate-sync-dal";
import { CertificateSyncStatus } from "@app/services/certificate-sync/certificate-sync-enums";
import { TCertificateDALFactory } from "@app/services/certificate/certificate-dal";
import { containsCompositeCertificate } from "@app/services/certificate/certificate-fns";
import { TOidcIssuerServiceFactory } from "@app/services/oidc-issuer/oidc-issuer-service";

import { AWS_CERTIFICATE_MANAGER_PKI_SYNC_LIST_OPTION } from "./aws-certificate-manager/aws-certificate-manager-pki-sync-constants";
import { awsCertificateManagerPkiSyncFactory } from "./aws-certificate-manager/aws-certificate-manager-pki-sync-fns";
import { AWS_ELASTIC_LOAD_BALANCER_PKI_SYNC_LIST_OPTION } from "./aws-elastic-load-balancer/aws-elastic-load-balancer-pki-sync-constants";
import { awsElasticLoadBalancerPkiSyncFactory } from "./aws-elastic-load-balancer/aws-elastic-load-balancer-pki-sync-fns";
import { AWS_SECRETS_MANAGER_PKI_SYNC_LIST_OPTION } from "./aws-secrets-manager/aws-secrets-manager-pki-sync-constants";
import { awsSecretsManagerPkiSyncFactory } from "./aws-secrets-manager/aws-secrets-manager-pki-sync-fns";
import { AZURE_KEY_VAULT_PKI_SYNC_LIST_OPTION } from "./azure-key-vault/azure-key-vault-pki-sync-constants";
import { azureKeyVaultPkiSyncFactory } from "./azure-key-vault/azure-key-vault-pki-sync-fns";
import { chefPkiSyncFactory } from "./chef/chef-pki-sync-fns";
import { CHEF_PKI_SYNC_LIST_OPTION } from "./chef/chef-pki-sync-list-constants";
import { CLOUDFLARE_CUSTOM_CERTIFICATE_PKI_SYNC_LIST_OPTION } from "./cloudflare-custom-certificate/cloudflare-custom-certificate-pki-sync-constants";
import { cloudflareCustomCertificatePkiSyncFactory } from "./cloudflare-custom-certificate/cloudflare-custom-certificate-pki-sync-fns";
import { F5_BIG_IP_PKI_SYNC_LIST_OPTION } from "./f5-big-ip/f5-big-ip-pki-sync-constants";
import { f5BigIpPkiSyncFactory } from "./f5-big-ip/f5-big-ip-pki-sync-fns";
import {
  GCP_CERTIFICATE_MANAGER_PKI_SYNC_LIST_OPTION,
  GCP_MAX_CERTIFICATES_PER_MAP_ENTRY
} from "./gcp-certificate-manager/gcp-certificate-manager-pki-sync-constants";
import { gcpCertificateManagerPkiSyncFactory } from "./gcp-certificate-manager/gcp-certificate-manager-pki-sync-fns";
import {
  TGcpCertificateManagerPkiSyncConfig,
  TGcpCertificateManagerPkiSyncConfigUpdate
} from "./gcp-certificate-manager/gcp-certificate-manager-pki-sync-types";
import {
  buildGcpTooManyCertificatesMessage,
  resolveGcpCertificateManagerConfigUpdate
} from "./gcp-certificate-manager/gcp-certificate-manager-pki-sync-update-fns";
import { IMPERVA_PKI_SYNC_LIST_OPTION } from "./imperva/imperva-pki-sync-constants";
import { impervaPkiSyncFactory } from "./imperva/imperva-pki-sync-fns";
import { KEMP_LOADMASTER_PKI_SYNC_LIST_OPTION } from "./kemp-loadmaster/kemp-loadmaster-pki-sync-constants";
import { kempLoadMasterPkiSyncFactory } from "./kemp-loadmaster/kemp-loadmaster-pki-sync-fns";
import {
  LINUX_SERVER_DEFAULT_EXPORT_FORMAT,
  LINUX_SERVER_PKI_SYNC_LIST_OPTION
} from "./linux-server/linux-server-pki-sync-constants";
import { linuxServerPkiSyncFactory } from "./linux-server/linux-server-pki-sync-fns";
import { NETSCALER_PKI_SYNC_LIST_OPTION } from "./netscaler/netscaler-pki-sync-constants";
import { netScalerPkiSyncFactory } from "./netscaler/netscaler-pki-sync-fns";
import { NUTANIX_PRISM_CENTRAL_PKI_SYNC_LIST_OPTION } from "./nutanix-prism-central/nutanix-prism-central-pki-sync-constants";
import { nutanixPrismCentralPkiSyncFactory } from "./nutanix-prism-central/nutanix-prism-central-pki-sync-fns";
import {
  PALO_ALTO_NETWORKS_PKI_SYNC_DESTINATIONS,
  PALO_ALTO_NETWORKS_PKI_SYNC_LIST_OPTION,
  PALO_ALTO_NETWORKS_SSL_TLS_PROFILE_PKI_SYNC_LIST_OPTION
} from "./palo-alto-networks/palo-alto-networks-pki-sync-constants";
import {
  assertPaloAltoNetworksUnlinkKeepsProfileCertificate,
  paloAltoNetworksPkiSyncFactory
} from "./palo-alto-networks/palo-alto-networks-pki-sync-fns";
import {
  buildManagedCertificateNameRegexSource,
  certificateNameSchemaAllowsMultipleCertificates,
  SHORT_UUID_NAME_REGEX_FRAGMENT,
  UUID_NAME_REGEX_FRAGMENT
} from "./pki-sync-certificate-name-fns";
import { TPkiSyncDALFactory } from "./pki-sync-dal";
import {
  getOwnDeliveredFiles,
  hasOwnDeliveredFiles,
  isCertificateRetired,
  MAX_RENEWAL_HOPS_CHECKED
} from "./pki-sync-delivered-files-fns";
import { PkiSync } from "./pki-sync-enums";
import { PkiSyncError } from "./pki-sync-errors";
import { isExportFormatBlockedByFips, isKeystoreExportFormat, PkiSyncExportFormat } from "./pki-sync-export-fns";
import { hasAnyPkiSyncFilter, PKI_SYNC_FILTER_KINDS, TPkiSyncFilterKind } from "./pki-sync-filter-fns";
import { getHealthCheckCommand } from "./pki-sync-health-check-command-fns";
import {
  findSingleCertificateHostCommandVariables,
  formatHostCommandVariables,
  HostCommandKind,
  HostCommandVariable,
  THostCommandResult
} from "./pki-sync-host-command-fns";
import {
  getPkiSyncConnectionApps,
  isHostCommandVariableAvailable,
  PKI_SYNC_COMPOSITE_KEY_SUPPORT_MAP,
  PKI_SYNC_NAME_MAP
} from "./pki-sync-maps";
import { getPostSyncCommand } from "./pki-sync-post-sync-command-fns";
import {
  TCertificateMap,
  THealthCheckTarget,
  TPkiSyncCertificateKeyDeps,
  TPkiSyncFilters,
  TPkiSyncRemovalOptions,
  TPkiSyncSyncResult,
  TPkiSyncWithCredentials
} from "./pki-sync-types";
import {
  findWindowsStoreOptionsTooLongMessage,
  WINDOWS_CERTIFICATE_STORE_PKI_SYNC_LIST_OPTION,
  WindowsIisBindingSchema
} from "./windows-certificate-store";
import {
  assertWindowsCertificateStoreUnlinkKeepsBindingCertificate,
  ONE_CERTIFICATE_WITH_BINDINGS_MESSAGE,
  runWindowsCertificateStoreHealthCheck,
  testWindowsCertificateStoreReachability,
  windowsCertificateStorePkiSyncFactory
} from "./windows-certificate-store/windows-certificate-store-pki-sync-fns";
import {
  WINDOWS_SERVER_DEFAULT_EXPORT_FORMAT,
  WINDOWS_SERVER_PKI_SYNC_LIST_OPTION
} from "./windows-server/windows-server-pki-sync-constants";
import { windowsServerPkiSyncFactory } from "./windows-server/windows-server-pki-sync-fns";

const PKI_SYNC_LIST_OPTIONS = {
  [PkiSync.AzureKeyVault]: AZURE_KEY_VAULT_PKI_SYNC_LIST_OPTION,
  [PkiSync.AwsCertificateManager]: AWS_CERTIFICATE_MANAGER_PKI_SYNC_LIST_OPTION,
  [PkiSync.AwsSecretsManager]: AWS_SECRETS_MANAGER_PKI_SYNC_LIST_OPTION,
  [PkiSync.AwsElasticLoadBalancer]: AWS_ELASTIC_LOAD_BALANCER_PKI_SYNC_LIST_OPTION,
  [PkiSync.Chef]: CHEF_PKI_SYNC_LIST_OPTION,
  [PkiSync.GcpCertificateManager]: GCP_CERTIFICATE_MANAGER_PKI_SYNC_LIST_OPTION,
  [PkiSync.CloudflareCustomCertificate]: CLOUDFLARE_CUSTOM_CERTIFICATE_PKI_SYNC_LIST_OPTION,
  [PkiSync.NetScaler]: NETSCALER_PKI_SYNC_LIST_OPTION,
  [PkiSync.PaloAltoNetworks]: PALO_ALTO_NETWORKS_PKI_SYNC_LIST_OPTION,
  [PkiSync.PaloAltoNetworksSslTlsProfile]: PALO_ALTO_NETWORKS_SSL_TLS_PROFILE_PKI_SYNC_LIST_OPTION,
  [PkiSync.F5BigIp]: F5_BIG_IP_PKI_SYNC_LIST_OPTION,
  [PkiSync.KempLoadMaster]: KEMP_LOADMASTER_PKI_SYNC_LIST_OPTION,
  [PkiSync.Imperva]: IMPERVA_PKI_SYNC_LIST_OPTION,
  [PkiSync.LinuxServer]: LINUX_SERVER_PKI_SYNC_LIST_OPTION,
  [PkiSync.WindowsServer]: WINDOWS_SERVER_PKI_SYNC_LIST_OPTION,
  [PkiSync.WindowsCertificateStore]: WINDOWS_CERTIFICATE_STORE_PKI_SYNC_LIST_OPTION,
  [PkiSync.NutanixPrismCentral]: NUTANIX_PRISM_CENTRAL_PKI_SYNC_LIST_OPTION
};

// Creation path only, never pki-sync-queue, so existing syncs keep running after a downgrade.
export const assertPkiSyncLicense = async (licenseService: TLicenseService, orgId: string, errorMessage?: string) => {
  const plan = await licenseService.getPlan(orgId);

  if (!plan.has(PlanFeature.PkiSyncs)) {
    throw new BadRequestError({
      message:
        errorMessage ||
        "Failed to create certificate sync due to plan restriction. Upgrade plan to create certificate sync."
    });
  }
};

const SERVER_PKI_SYNC_DESTINATIONS = new Set<PkiSync>([PkiSync.LinuxServer, PkiSync.WindowsServer]);

export const listPkiSyncOptions = () => {
  const unsupportedExportFormats = Object.values(PkiSyncExportFormat).filter(isExportFormatBlockedByFips);
  return Object.values(PKI_SYNC_LIST_OPTIONS)
    .map((option) => {
      const additionalConnections = getPkiSyncConnectionApps(option.destination).filter(
        (app) => app !== option.connection
      );
      return {
        ...option,
        ...(additionalConnections.length ? { additionalConnections } : {}),
        ...(SERVER_PKI_SYNC_DESTINATIONS.has(option.destination) && unsupportedExportFormats.length
          ? { unsupportedExportFormats }
          : {})
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
};

export const isPkiSyncSerialisedPerConnection = (destination: PkiSync) =>
  PALO_ALTO_NETWORKS_PKI_SYNC_DESTINATIONS.includes(destination);

// Destinations whose run can outlast the sync lock's TTL and whose runs must never overlap: a Palo Alto commit, and a
// Windows Server Certificate Store run, which sends one script per certificate and saves what it installed at the end.
export const doesPkiSyncRunKeepLocksAlive = (destination: PkiSync) =>
  isPkiSyncSerialisedPerConnection(destination) || destination === PkiSync.WindowsCertificateStore;

type TPkiSyncUnlinkAssertion = (args: {
  pkiSync: { syncOptions: unknown; destinationConfig: unknown };
  remainingCertificateCount: number;
  remainingCertificateIds: string[];
  unlinkedAtDestinationCount: number;
  removalOptions?: TPkiSyncRemovalOptions;
  certificateKeyDeps: TPkiSyncCertificateKeyDeps;
}) => void | Promise<void>;

const PKI_SYNC_UNLINK_ASSERTIONS: Partial<Record<PkiSync, TPkiSyncUnlinkAssertion>> = {
  [PkiSync.PaloAltoNetworksSslTlsProfile]: assertPaloAltoNetworksUnlinkKeepsProfileCertificate,
  [PkiSync.WindowsCertificateStore]: assertWindowsCertificateStoreUnlinkKeepsBindingCertificate
};

export const getPkiSyncUnlinkAssertion = (destination: PkiSync) => PKI_SYNC_UNLINK_ASSERTIONS[destination];

export const getPkiSyncProviderCapabilities = (destination: PkiSync) => {
  const providerOption = PKI_SYNC_LIST_OPTIONS[destination];
  if (!providerOption) {
    throw new BadRequestError({ message: `Unsupported certificate sync destination: ${destination}` });
  }

  return {
    canImportCertificates: providerOption.canImportCertificates,
    canRemoveCertificates: providerOption.canRemoveCertificates,
    canRunPostSyncCommand: providerOption.canRunPostSyncCommand,
    canRunHealthCheckCommand: providerOption.canRunHealthCheckCommand
  };
};

const getPkiSyncMaxCertificates = (destination: PkiSync): number | undefined => {
  const providerOption = PKI_SYNC_LIST_OPTIONS[destination];
  if (providerOption && "maxCertificates" in providerOption) {
    return providerOption.maxCertificates;
  }
  return undefined;
};

export const resolvePkiSyncDestinationConfigUpdate = (
  destination: PkiSync,
  previousConfig: Record<string, unknown>,
  nextConfig: Record<string, unknown>
): Record<string, unknown> => {
  if (destination === PkiSync.GcpCertificateManager) {
    return resolveGcpCertificateManagerConfigUpdate(
      previousConfig as TGcpCertificateManagerPkiSyncConfig,
      nextConfig as TGcpCertificateManagerPkiSyncConfigUpdate
    ) as Record<string, unknown>;
  }

  return nextConfig;
};

// The sync options an update saves. A Windows Server Certificate Store sync's update names only the options it changes, so they are
// merged over the stored ones and an option left out keeps its value. Every other destination saves what was sent.
export const resolvePkiSyncOptionsUpdate = (
  destination: PkiSync,
  storedOptions: Record<string, unknown>,
  nextOptions: Record<string, unknown>
): Record<string, unknown> => {
  if (destination !== PkiSync.WindowsCertificateStore) return nextOptions;

  const merged = {
    ...storedOptions,
    ...Object.fromEntries(Object.entries(nextOptions).filter(([, value]) => value !== undefined))
  };
  const tooLong = findWindowsStoreOptionsTooLongMessage(merged);
  if (tooLong) throw new BadRequestError({ message: tooLong });
  return merged;
};

export const matchesSchema = <T extends ZodSchema>(schema: T, data: unknown): data is z.infer<T> => {
  return schema.safeParse(data).success;
};

const MAX_SYNC_MESSAGE_LENGTH = 1024;

export const truncateSyncMessage = (message: string): string =>
  message.length > MAX_SYNC_MESSAGE_LENGTH ? `${message.slice(0, MAX_SYNC_MESSAGE_LENGTH - 3)}...` : message;

export const parsePkiSyncErrorMessage = (error: unknown): string => {
  if (error instanceof Error) {
    return truncateSyncMessage(error.message);
  }

  if (typeof error === "string") {
    return truncateSyncMessage(error);
  }

  return "An unknown error occurred during certificate sync operation";
};

export const matchesCertificateNameSchema = (name: string, schema?: string): boolean => {
  if (!schema) return true;

  const pattern = buildManagedCertificateNameRegexSource(schema, {
    uuid: UUID_NAME_REGEX_FRAGMENT,
    shortUuid: SHORT_UUID_NAME_REGEX_FRAGMENT,
    freeText: "[a-zA-Z0-9._-]*"
  });

  return new RE2(`^${pattern}$`).test(name);
};

const checkPkiSyncDestination = (pkiSync: TPkiSyncWithCredentials, destination: PkiSync): void => {
  if (pkiSync.destination !== destination) {
    throw new Error(`Invalid certificate sync destination: ${pkiSync.destination}`);
  }
};

const PKI_SYNC_DEFAULT_EXPORT_FORMAT_MAP: Partial<Record<PkiSync, PkiSyncExportFormat>> = {
  [PkiSync.LinuxServer]: LINUX_SERVER_DEFAULT_EXPORT_FORMAT,
  [PkiSync.WindowsServer]: WINDOWS_SERVER_DEFAULT_EXPORT_FORMAT
};

const COMPOSITE_SKIPPED_METADATA_KEY = "compositeSkipped";

type TCompositeCandidateRecord = { syncMetadata?: unknown; syncStatus?: string | null };

const isMarkedCompositeSkipped = (syncMetadata: unknown) =>
  Boolean((syncMetadata as Record<string, unknown> | null | undefined)?.[COMPOSITE_SKIPPED_METADATA_KEY]);

const isUndeliveredCompositeCertificate = (
  certificate: { keyAlgorithm?: string | null; signatureAlgorithm?: string | null },
  syncRecord?: TCompositeCandidateRecord
) =>
  isCompositeAlgorithm(certificate.keyAlgorithm) ||
  isCompositeAlgorithm(certificate.signatureAlgorithm) ||
  isMarkedCompositeSkipped(syncRecord?.syncMetadata);

const markCompositeSkippedRecords = async (
  pkiSyncId: string,
  syncRecords: { certificateId?: string | null; syncMetadata?: unknown }[],
  skippedCertificateIds: Set<string>,
  certificateSyncDAL: Pick<TCertificateSyncDALFactory, "setSyncMetadataFlag">
) => {
  const unmarkedSkippedIds = syncRecords
    .filter(
      (record) =>
        record.certificateId &&
        skippedCertificateIds.has(record.certificateId) &&
        !isMarkedCompositeSkipped(record.syncMetadata)
    )
    .map((record) => record.certificateId as string);
  if (unmarkedSkippedIds.length) {
    await certificateSyncDAL.setSyncMetadataFlag(pkiSyncId, COMPOSITE_SKIPPED_METADATA_KEY, unmarkedSkippedIds);
  }
};

const excludeUnsupportedCompositeCertificates = (pkiSync: TPkiSyncWithCredentials, certificateMap: TCertificateMap) => {
  const isKeystoreExport = isKeystoreExportFormat(
    pkiSync.syncOptions?.exportFormat ?? PKI_SYNC_DEFAULT_EXPORT_FORMAT_MAP[pkiSync.destination]
  );
  if (PKI_SYNC_COMPOSITE_KEY_SUPPORT_MAP[pkiSync.destination] && !isKeystoreExport) {
    return {
      syncableCertificateMap: certificateMap,
      skippedCertificates: [],
      skippedCertificateIds: new Set<string>(),
      canSkipCompositeCertificates: false
    };
  }

  const reason = isKeystoreExport
    ? "Infisical delivers composite certificates only in PEM format. Use the PEM export format instead."
    : `${PKI_SYNC_NAME_MAP[pkiSync.destination]} doesn't support composite ML-DSA certificates.`;
  const syncableCertificateMap: TCertificateMap = {};
  const skippedCertificates: { name: string; reason: string }[] = [];
  const skippedCertificateIds = new Set<string>();
  Object.entries(certificateMap).forEach(([name, entry]) => {
    if (containsCompositeCertificate(entry.cert, entry.fullCertificateChain ?? entry.certificateChain)) {
      skippedCertificates.push({ name, reason });
      if (entry.certificateId) skippedCertificateIds.add(entry.certificateId);
    } else {
      syncableCertificateMap[name] = entry;
    }
  });
  return { syncableCertificateMap, skippedCertificates, skippedCertificateIds, canSkipCompositeCertificates: true };
};

const findUndeliveredCompositeSlotHolderIds = async (
  certificateMap: TCertificateMap,
  syncRecords: (TCompositeCandidateRecord & { certificateId?: string | null; externalIdentifier?: string | null })[],
  certificateDAL: Pick<TCertificateDALFactory, "find">
) => {
  const mappedCertificateIds = new Set(Object.values(certificateMap).map((entry) => entry.certificateId));
  const candidateIds = syncRecords
    .filter(
      (record) =>
        record.certificateId &&
        record.externalIdentifier &&
        !hasOwnDeliveredFiles(record.syncMetadata) &&
        !mappedCertificateIds.has(record.certificateId)
    )
    .map((record) => record.certificateId as string);
  if (!candidateIds.length) return [];
  const syncRecordsByCertificateId = new Map(syncRecords.map((record) => [record.certificateId, record]));
  const candidates = await certificateDAL.find({ $in: { id: candidateIds } });
  return candidates
    .filter(
      (certificate) =>
        !certificate.renewedByCertificateId &&
        isUndeliveredCompositeCertificate(certificate, syncRecordsByCertificateId.get(certificate.id))
    )
    .map(({ id }) => id);
};

const findDeliveredPredecessor = async (
  certificateId: string,
  certificateDAL: Pick<TCertificateDALFactory, "findById">,
  syncRecordsByCertificateId: Map<string, TCompositeCandidateRecord>
) => {
  const ancestorIds: string[] = [];
  const possiblyDeliveredPredecessors: Parameters<typeof isCertificateRetired>[0][] = [];
  const areAllRetired = () => possiblyDeliveredPredecessors.every((predecessor) => isCertificateRetired(predecessor));
  let current = await certificateDAL.findById(certificateId);
  let immediateCompositePredecessor: Parameters<typeof isCertificateRetired>[0] | undefined;
  for (let hop = 0; current?.renewedFromCertificateId && hop < MAX_RENEWAL_HOPS_CHECKED; hop += 1) {
    // eslint-disable-next-line no-await-in-loop
    const predecessor = await certificateDAL.findById(current.renewedFromCertificateId);
    if (!predecessor) {
      return { isGone: possiblyDeliveredPredecessors.length ? areAllRetired() : true, ancestorIds };
    }
    ancestorIds.push(predecessor.id);
    const predecessorRecord = syncRecordsByCertificateId.get(predecessor.id);
    if (hasOwnDeliveredFiles(predecessorRecord?.syncMetadata)) {
      possiblyDeliveredPredecessors.push(predecessor);
      return { isGone: areAllRetired(), ancestorIds };
    }
    if (!isUndeliveredCompositeCertificate(predecessor, predecessorRecord)) {
      possiblyDeliveredPredecessors.push(predecessor);
      if (predecessorRecord?.syncStatus === CertificateSyncStatus.Succeeded) {
        return { isGone: areAllRetired(), ancestorIds };
      }
    } else if (!immediateCompositePredecessor) {
      immediateCompositePredecessor = predecessor;
    }
    current = predecessor;
  }
  const isWalkIncomplete = Boolean(current?.renewedFromCertificateId);
  let isGone = false;
  if (!isWalkIncomplete) {
    if (possiblyDeliveredPredecessors.length) isGone = areAllRetired();
    else if (immediateCompositePredecessor) isGone = isCertificateRetired(immediateCompositePredecessor);
  }
  return { isGone, ancestorIds, isWalkIncomplete };
};

type TSyncCertificatesDependencies = {
  connectionAccessService: Pick<
    TConnectionAccessService,
    "findById" | "reveal" | "saveRefreshedCredentials" | "revealStored"
  >;
  kmsDataKeyService: TKmsDataKeyService;
  certificateSecretDAL: TPkiSyncCertificateKeyDeps["certificateSecretDAL"];
  kmsKeyService: TPkiSyncCertificateKeyDeps["kmsKeyService"];
  certificateDAL: TCertificateDALFactory;
  certificateSyncDAL: TCertificateSyncDALFactory;
  pkiSyncDAL: Pick<
    TPkiSyncDALFactory,
    | "find"
    | "findByDestinationAndOrgId"
    | "findWindowsCertificateStoreSyncsHoldingCertificates"
    | "updateDestinationState"
    | "findById"
    | "primaryNode"
  >;
  gatewayConnectionService?: Pick<
    TGatewayConnectionService,
    "getPlatformConnectionDetailsByGatewayId" | "withProxy" | "agent"
  >;
  gatewayRoutingService?: Pick<TGatewayRoutingService, "resolveEffectiveGatewayId">;
  gatewayReadService?: Pick<TGatewayReadService, "getGatewayById">;
  keyStore: Pick<TKeyStoreFactory, "getItem" | "setItemWithExpiry">;
  oidcIssuerService: Pick<TOidcIssuerServiceFactory, "signToken">;
  instanceConfigService: TInstanceConfigService;
};

const syncCertificatesToDestination = async (
  pkiSync: TPkiSyncWithCredentials,
  certificateMap: TCertificateMap,
  dependencies: TSyncCertificatesDependencies
): Promise<TPkiSyncSyncResult> => {
  switch (pkiSync.destination) {
    case PkiSync.AzureKeyVault: {
      checkPkiSyncDestination(pkiSync, PkiSync.AzureKeyVault as PkiSync);
      const azureKeyVaultPkiSync = azureKeyVaultPkiSyncFactory({
        connectionAccessService: dependencies.connectionAccessService,
        kmsDataKeyService: dependencies.kmsDataKeyService,
        certificateDAL: dependencies.certificateDAL,
        certificateSyncDAL: dependencies.certificateSyncDAL,
        oidcIssuerService: dependencies.oidcIssuerService,
        instanceConfigService: dependencies.instanceConfigService
      });
      return azureKeyVaultPkiSync.syncCertificates(pkiSync, certificateMap);
    }
    case PkiSync.AwsCertificateManager: {
      checkPkiSyncDestination(pkiSync, PkiSync.AwsCertificateManager as PkiSync);
      const awsCertificateManagerPkiSync = awsCertificateManagerPkiSyncFactory({
        connectionAccessService: dependencies.connectionAccessService,
        kmsDataKeyService: dependencies.kmsDataKeyService,
        certificateDAL: dependencies.certificateDAL,
        certificateSyncDAL: dependencies.certificateSyncDAL,
        instanceConfigService: dependencies.instanceConfigService
      });
      return awsCertificateManagerPkiSync.syncCertificates(pkiSync, certificateMap);
    }
    case PkiSync.AwsSecretsManager: {
      checkPkiSyncDestination(pkiSync, PkiSync.AwsSecretsManager as PkiSync);
      const awsSecretsManagerPkiSync = awsSecretsManagerPkiSyncFactory({
        certificateDAL: dependencies.certificateDAL,
        certificateSyncDAL: dependencies.certificateSyncDAL,
        instanceConfigService: dependencies.instanceConfigService
      });
      return awsSecretsManagerPkiSync.syncCertificates(pkiSync, certificateMap);
    }
    case PkiSync.Chef: {
      checkPkiSyncDestination(pkiSync, PkiSync.Chef as PkiSync);
      const chefPkiSync = chefPkiSyncFactory({
        certificateDAL: dependencies.certificateDAL,
        certificateSyncDAL: dependencies.certificateSyncDAL,
        gatewayConnectionService: dependencies.gatewayConnectionService,
        gatewayRoutingService: dependencies.gatewayRoutingService
      });
      return chefPkiSync.syncCertificates(pkiSync, certificateMap);
    }
    case PkiSync.AwsElasticLoadBalancer: {
      checkPkiSyncDestination(pkiSync, PkiSync.AwsElasticLoadBalancer as PkiSync);
      const awsElasticLoadBalancerPkiSync = awsElasticLoadBalancerPkiSyncFactory({
        connectionAccessService: dependencies.connectionAccessService,
        kmsDataKeyService: dependencies.kmsDataKeyService,
        certificateDAL: dependencies.certificateDAL,
        certificateSyncDAL: dependencies.certificateSyncDAL,
        instanceConfigService: dependencies.instanceConfigService
      });
      return awsElasticLoadBalancerPkiSync.syncCertificates(pkiSync, certificateMap);
    }
    case PkiSync.CloudflareCustomCertificate: {
      checkPkiSyncDestination(pkiSync, PkiSync.CloudflareCustomCertificate as PkiSync);
      const cloudflareCustomCertificatePkiSync = cloudflareCustomCertificatePkiSyncFactory({
        certificateDAL: dependencies.certificateDAL,
        certificateSyncDAL: dependencies.certificateSyncDAL
      });
      return cloudflareCustomCertificatePkiSync.syncCertificates(pkiSync, certificateMap);
    }
    case PkiSync.NetScaler: {
      checkPkiSyncDestination(pkiSync, PkiSync.NetScaler as PkiSync);
      const netScalerPkiSync = netScalerPkiSyncFactory({
        certificateDAL: dependencies.certificateDAL,
        certificateSyncDAL: dependencies.certificateSyncDAL,
        gatewayConnectionService: dependencies.gatewayConnectionService,
        gatewayRoutingService: dependencies.gatewayRoutingService
      });
      return netScalerPkiSync.syncCertificates(pkiSync, certificateMap);
    }
    case PkiSync.PaloAltoNetworks:
    case PkiSync.PaloAltoNetworksSslTlsProfile: {
      const paloAltoNetworksPkiSync = paloAltoNetworksPkiSyncFactory({
        certificateDAL: dependencies.certificateDAL,
        certificateSyncDAL: dependencies.certificateSyncDAL,
        gatewayConnectionService: dependencies.gatewayConnectionService,
        gatewayRoutingService: dependencies.gatewayRoutingService
      });
      return paloAltoNetworksPkiSync.syncCertificates(pkiSync, certificateMap);
    }
    case PkiSync.F5BigIp: {
      checkPkiSyncDestination(pkiSync, PkiSync.F5BigIp as PkiSync);
      const f5BigIpPkiSync = f5BigIpPkiSyncFactory({
        certificateDAL: dependencies.certificateDAL,
        certificateSyncDAL: dependencies.certificateSyncDAL,
        gatewayConnectionService: dependencies.gatewayConnectionService,
        gatewayRoutingService: dependencies.gatewayRoutingService
      });
      return f5BigIpPkiSync.syncCertificates(pkiSync, certificateMap);
    }
    case PkiSync.KempLoadMaster: {
      checkPkiSyncDestination(pkiSync, PkiSync.KempLoadMaster as PkiSync);
      const kempLoadMasterPkiSync = kempLoadMasterPkiSyncFactory({
        certificateDAL: dependencies.certificateDAL,
        certificateSyncDAL: dependencies.certificateSyncDAL,
        gatewayConnectionService: dependencies.gatewayConnectionService,
        gatewayRoutingService: dependencies.gatewayRoutingService
      });
      return kempLoadMasterPkiSync.syncCertificates(pkiSync, certificateMap);
    }
    case PkiSync.Imperva: {
      checkPkiSyncDestination(pkiSync, PkiSync.Imperva as PkiSync);
      const impervaPkiSync = impervaPkiSyncFactory({
        certificateDAL: dependencies.certificateDAL,
        certificateSyncDAL: dependencies.certificateSyncDAL,
        gatewayConnectionService: dependencies.gatewayConnectionService,
        gatewayRoutingService: dependencies.gatewayRoutingService
      });
      return impervaPkiSync.syncCertificates(pkiSync, certificateMap);
    }
    case PkiSync.LinuxServer: {
      checkPkiSyncDestination(pkiSync, PkiSync.LinuxServer as PkiSync);
      const linuxServerPkiSync = linuxServerPkiSyncFactory({
        certificateSyncDAL: dependencies.certificateSyncDAL,
        certificateDAL: dependencies.certificateDAL,
        gatewayConnectionService: dependencies.gatewayConnectionService,
        gatewayRoutingService: dependencies.gatewayRoutingService,
        gatewayReadService: dependencies.gatewayReadService,
        keyStore: dependencies.keyStore
      });
      return linuxServerPkiSync.syncCertificates(pkiSync, certificateMap);
    }
    case PkiSync.WindowsServer: {
      checkPkiSyncDestination(pkiSync, PkiSync.WindowsServer as PkiSync);
      if (!dependencies.gatewayConnectionService) {
        throw new Error("Windows Server sync requires a gateway to reach the host.");
      }
      const windowsServerPkiSync = windowsServerPkiSyncFactory({
        certificateSyncDAL: dependencies.certificateSyncDAL,
        certificateDAL: dependencies.certificateDAL,
        gatewayConnectionService: dependencies.gatewayConnectionService,
        gatewayRoutingService: dependencies.gatewayRoutingService,
        gatewayReadService: dependencies.gatewayReadService,
        keyStore: dependencies.keyStore
      });
      return windowsServerPkiSync.syncCertificates(pkiSync, certificateMap);
    }
    case PkiSync.WindowsCertificateStore: {
      checkPkiSyncDestination(pkiSync, PkiSync.WindowsCertificateStore as PkiSync);
      if (!dependencies.gatewayConnectionService) {
        throw new Error("Windows Server Certificate Store sync requires a gateway to reach the host.");
      }
      return windowsCertificateStorePkiSyncFactory({
        certificateSyncDAL: dependencies.certificateSyncDAL,
        certificateDAL: dependencies.certificateDAL,
        pkiSyncDAL: dependencies.pkiSyncDAL,
        gatewayConnectionService: dependencies.gatewayConnectionService,
        gatewayRoutingService: dependencies.gatewayRoutingService,
        gatewayReadService: dependencies.gatewayReadService,
        keyStore: dependencies.keyStore,
        kmsDataKeyService: dependencies.kmsDataKeyService,
        certificateSecretDAL: dependencies.certificateSecretDAL,
        kmsKeyService: dependencies.kmsKeyService,
        connectionAccessService: dependencies.connectionAccessService
      }).syncCertificates(pkiSync, certificateMap);
    }
    case PkiSync.NutanixPrismCentral: {
      checkPkiSyncDestination(pkiSync, PkiSync.NutanixPrismCentral as PkiSync);
      const nutanixPkiSync = nutanixPrismCentralPkiSyncFactory({
        certificateDAL: dependencies.certificateDAL,
        certificateSyncDAL: dependencies.certificateSyncDAL,
        gatewayConnectionService: dependencies.gatewayConnectionService,
        gatewayRoutingService: dependencies.gatewayRoutingService
      });
      return nutanixPkiSync.syncCertificates(pkiSync, certificateMap);
    }
    case PkiSync.GcpCertificateManager: {
      checkPkiSyncDestination(pkiSync, PkiSync.GcpCertificateManager as PkiSync);
      const gcpCertificateManagerPkiSync = gcpCertificateManagerPkiSyncFactory({
        certificateDAL: dependencies.certificateDAL,
        certificateSyncDAL: dependencies.certificateSyncDAL,
        gcpAuthDeps: {
          connectionAccessService: dependencies.connectionAccessService,
          kmsDataKeyService: dependencies.kmsDataKeyService,
          oidcIssuerService: dependencies.oidcIssuerService,
          instanceConfigService: dependencies.instanceConfigService
        }
      });
      return gcpCertificateManagerPkiSync.syncCertificates(pkiSync, certificateMap);
    }
    default:
      throw new Error(`Unsupported certificate sync destination: ${String(pkiSync.destination)}`);
  }
};

export const PkiSyncFns = {
  getCertificates: async (
    pkiSync: TPkiSyncWithCredentials,
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    dependencies: {
      connectionAccessService: Pick<
        TConnectionAccessService,
        "findById" | "reveal" | "saveRefreshedCredentials" | "revealStored"
      >;
      kmsDataKeyService: TKmsDataKeyService;
      certificateDAL: TCertificateDALFactory;
      certificateSyncDAL: TCertificateSyncDALFactory;
    }
  ): Promise<TCertificateMap> => {
    switch (pkiSync.destination) {
      case PkiSync.AzureKeyVault: {
        throw new Error(
          "Azure Key Vault does not support importing certificates into Infisical (private keys cannot be extracted)"
        );
      }
      case PkiSync.AwsCertificateManager: {
        throw new Error(
          "AWS Certificate Manager does not support importing certificates into Infisical (private keys cannot be extracted)"
        );
      }
      case PkiSync.AwsSecretsManager: {
        throw new Error("AWS Secrets Manager does not support importing certificates into Infisical");
      }
      case PkiSync.Chef: {
        throw new Error(
          "Chef does not support importing certificates into Infisical (private keys cannot be extracted securely)"
        );
      }
      case PkiSync.AwsElasticLoadBalancer: {
        throw new Error(
          "AWS Elastic Load Balancer does not support importing certificates into Infisical (certificates are stored in ACM)"
        );
      }
      case PkiSync.CloudflareCustomCertificate: {
        throw new Error(
          "Cloudflare Custom SSL Certificate does not support importing certificates into Infisical (private keys cannot be extracted)"
        );
      }
      case PkiSync.NetScaler: {
        throw new Error(
          "NetScaler does not support importing certificates into Infisical (private keys cannot be extracted)"
        );
      }
      case PkiSync.PaloAltoNetworks:
      case PkiSync.PaloAltoNetworksSslTlsProfile: {
        throw new Error("Palo Alto Networks does not support importing certificates into Infisical");
      }
      case PkiSync.F5BigIp: {
        throw new Error("F5 BIG-IP does not support importing certificates into Infisical");
      }
      case PkiSync.KempLoadMaster: {
        throw new Error(
          "Kemp LoadMaster does not support importing certificates into Infisical (private keys cannot be extracted)"
        );
      }
      case PkiSync.Imperva: {
        throw new Error(
          "Imperva does not support importing certificates into Infisical (private keys cannot be extracted)"
        );
      }
      case PkiSync.LinuxServer: {
        throw new Error("Linux Server does not support importing certificates into Infisical");
      }
      case PkiSync.WindowsServer: {
        throw new Error("Windows Server does not support importing certificates into Infisical");
      }
      case PkiSync.WindowsCertificateStore: {
        throw new Error("Windows Server Certificate Store does not support importing certificates into Infisical");
      }
      case PkiSync.NutanixPrismCentral: {
        throw new Error(
          "Nutanix Prism Central does not support importing certificates into Infisical (private keys cannot be extracted)"
        );
      }
      case PkiSync.GcpCertificateManager: {
        throw new Error(
          "GCP Certificate Manager does not support importing certificates into Infisical (private keys cannot be extracted)"
        );
      }
      default:
        throw new Error(`Unsupported certificate sync destination: ${String(pkiSync.destination)}`);
    }
  },

  syncCertificates: async (
    pkiSync: TPkiSyncWithCredentials,
    certificateMap: TCertificateMap,
    dependencies: TSyncCertificatesDependencies
  ): Promise<TPkiSyncSyncResult> => {
    const { syncableCertificateMap, skippedCertificates, skippedCertificateIds, canSkipCompositeCertificates } =
      excludeUnsupportedCompositeCertificates(pkiSync, certificateMap);
    const syncRecords = canSkipCompositeCertificates
      ? await dependencies.certificateSyncDAL.findByPkiSyncId(pkiSync.id)
      : [];
    await markCompositeSkippedRecords(pkiSync.id, syncRecords, skippedCertificateIds, dependencies.certificateSyncDAL);
    (await findUndeliveredCompositeSlotHolderIds(certificateMap, syncRecords, dependencies.certificateDAL)).forEach(
      (id) => skippedCertificateIds.add(id)
    );
    if (!skippedCertificates.length && !skippedCertificateIds.size) {
      return syncCertificatesToDestination(pkiSync, certificateMap, dependencies);
    }
    const syncRecordsByCertificateId = new Map(
      syncRecords
        .filter((record): record is typeof record & { certificateId: string } => Boolean(record.certificateId))
        .map((record) => [record.certificateId, record])
    );
    const skippedRecords = syncRecords.filter(
      (record) => record.certificateId && skippedCertificateIds.has(record.certificateId)
    );
    const deliveredPredecessors: { isGone: boolean; ancestorIds: string[]; isWalkIncomplete?: boolean }[] = [];
    for (const record of skippedRecords) {
      deliveredPredecessors.push(
        record.externalIdentifier && !hasOwnDeliveredFiles(record.syncMetadata)
          ? // eslint-disable-next-line no-await-in-loop
            await findDeliveredPredecessor(
              record.certificateId as string,
              dependencies.certificateDAL,
              syncRecordsByCertificateId
            )
          : { isGone: false, ancestorIds: [] }
      );
    }
    const retainedDestinationIdentifiers = new Set<string>();
    const retainedCertificateIds = new Set<string>();
    const unretainedSkippedCertificateIds = new Set<string>();
    skippedRecords.forEach((record, index) => {
      if (deliveredPredecessors[index].isGone) {
        if (record.certificateId) unretainedSkippedCertificateIds.add(record.certificateId);
        return;
      }
      if (record.externalIdentifier) {
        retainedDestinationIdentifiers.add(record.externalIdentifier);
        if (record.certificateId) retainedCertificateIds.add(record.certificateId);
        deliveredPredecessors[index].ancestorIds.forEach((id) => retainedCertificateIds.add(id));
        if (deliveredPredecessors[index].isWalkIncomplete) {
          syncRecords
            .filter((slotRecord) => slotRecord.externalIdentifier === record.externalIdentifier)
            .forEach((slotRecord) => slotRecord.certificateId && retainedCertificateIds.add(slotRecord.certificateId));
        }
      }
      getOwnDeliveredFiles(record.syncMetadata).forEach((file) => retainedDestinationIdentifiers.add(file));
    });
    const result = await syncCertificatesToDestination(
      { ...pkiSync, retainedDestinationIdentifiers, retainedCertificateIds, unretainedSkippedCertificateIds },
      syncableCertificateMap,
      dependencies
    );
    if (!skippedCertificates.length) return result;
    return {
      ...result,
      skipped: result.skipped + skippedCertificates.length,
      details: {
        ...result.details,
        skippedCertificates: [...(result.details?.skippedCertificates ?? []), ...skippedCertificates]
      }
    };
  },

  runHealthCheck: async (
    pkiSync: THealthCheckTarget,
    certificateMap: TCertificateMap,
    dependencies: {
      certificateSyncDAL: TCertificateSyncDALFactory;
      certificateDAL: Pick<TCertificateDALFactory, "findActiveCertificatesByIds" | "find">;
      gatewayConnectionService?: Pick<
        TGatewayConnectionService,
        "getPlatformConnectionDetailsByGatewayId" | "withProxy" | "agent"
      >;
      gatewayRoutingService?: Pick<TGatewayRoutingService, "resolveEffectiveGatewayId">;
      gatewayReadService?: Pick<TGatewayReadService, "getGatewayById">;
      keyStore: Pick<TKeyStoreFactory, "getItem" | "setItemWithExpiry">;
    }
  ): Promise<THostCommandResult | undefined> => {
    switch (pkiSync.destination) {
      case PkiSync.LinuxServer: {
        const linuxServerPkiSync = linuxServerPkiSyncFactory({
          certificateSyncDAL: dependencies.certificateSyncDAL,
          certificateDAL: dependencies.certificateDAL,
          gatewayConnectionService: dependencies.gatewayConnectionService,
          gatewayRoutingService: dependencies.gatewayRoutingService,
          gatewayReadService: dependencies.gatewayReadService,
          keyStore: dependencies.keyStore
        });
        return linuxServerPkiSync.runHealthCheck(pkiSync, certificateMap);
      }
      case PkiSync.WindowsServer: {
        if (!dependencies.gatewayConnectionService) {
          throw new PkiSyncError({
            shouldRetry: false,
            message: "Windows Server sync requires a gateway to reach the host."
          });
        }
        const windowsServerPkiSync = windowsServerPkiSyncFactory({
          certificateSyncDAL: dependencies.certificateSyncDAL,
          certificateDAL: dependencies.certificateDAL,
          gatewayConnectionService: dependencies.gatewayConnectionService,
          gatewayRoutingService: dependencies.gatewayRoutingService,
          gatewayReadService: dependencies.gatewayReadService,
          keyStore: dependencies.keyStore
        });
        return windowsServerPkiSync.runHealthCheck(pkiSync, certificateMap);
      }
      case PkiSync.WindowsCertificateStore: {
        if (!dependencies.gatewayConnectionService) {
          throw new PkiSyncError({
            shouldRetry: false,
            message: "Windows Server Certificate Store sync requires a gateway to reach the host."
          });
        }
        return runWindowsCertificateStoreHealthCheck(pkiSync, certificateMap, {
          gatewayConnectionService: dependencies.gatewayConnectionService,
          gatewayRoutingService: dependencies.gatewayRoutingService,
          gatewayReadService: dependencies.gatewayReadService,
          keyStore: dependencies.keyStore
        });
      }
      default:
        return undefined;
    }
  },

  testReachability: async (
    pkiSync: THealthCheckTarget,
    dependencies: {
      certificateSyncDAL: TCertificateSyncDALFactory;
      certificateDAL: Pick<TCertificateDALFactory, "findActiveCertificatesByIds" | "find">;
      gatewayConnectionService?: Pick<
        TGatewayConnectionService,
        "getPlatformConnectionDetailsByGatewayId" | "withProxy" | "agent"
      >;
      gatewayRoutingService?: Pick<TGatewayRoutingService, "resolveEffectiveGatewayId">;
      gatewayReadService?: Pick<TGatewayReadService, "getGatewayById">;
      keyStore: Pick<TKeyStoreFactory, "getItem" | "setItemWithExpiry">;
    }
  ): Promise<void> => {
    if (
      pkiSync.destination === PkiSync.PaloAltoNetworks ||
      pkiSync.destination === PkiSync.PaloAltoNetworksSslTlsProfile
    ) {
      await paloAltoNetworksPkiSyncFactory({
        certificateDAL: dependencies.certificateDAL,
        certificateSyncDAL: dependencies.certificateSyncDAL,
        gatewayConnectionService: dependencies.gatewayConnectionService,
        gatewayRoutingService: dependencies.gatewayRoutingService
      }).testReachability(pkiSync as unknown as TPkiSyncWithCredentials);
      return;
    }

    if (pkiSync.destination === PkiSync.LinuxServer) {
      const linuxServerPkiSync = linuxServerPkiSyncFactory({
        certificateSyncDAL: dependencies.certificateSyncDAL,
        certificateDAL: dependencies.certificateDAL,
        gatewayConnectionService: dependencies.gatewayConnectionService,
        gatewayRoutingService: dependencies.gatewayRoutingService,
        gatewayReadService: dependencies.gatewayReadService,
        keyStore: dependencies.keyStore
      });
      await linuxServerPkiSync.testReachability(pkiSync as unknown as TPkiSyncWithCredentials);
      return;
    }

    if (pkiSync.destination === PkiSync.WindowsServer) {
      if (!dependencies.gatewayConnectionService) {
        throw new PkiSyncError({
          shouldRetry: false,
          message: "Windows Server sync requires a gateway to reach the host."
        });
      }
      const windowsServerPkiSync = windowsServerPkiSyncFactory({
        certificateSyncDAL: dependencies.certificateSyncDAL,
        certificateDAL: dependencies.certificateDAL,
        gatewayConnectionService: dependencies.gatewayConnectionService,
        gatewayRoutingService: dependencies.gatewayRoutingService,
        gatewayReadService: dependencies.gatewayReadService,
        keyStore: dependencies.keyStore
      });
      await windowsServerPkiSync.testReachability(pkiSync as unknown as TPkiSyncWithCredentials);
      return;
    }

    if (pkiSync.destination === PkiSync.WindowsCertificateStore) {
      if (!dependencies.gatewayConnectionService) {
        throw new PkiSyncError({
          shouldRetry: false,
          message: "Windows Server Certificate Store sync requires a gateway to reach the host."
        });
      }
      await testWindowsCertificateStoreReachability(pkiSync as unknown as TPkiSyncWithCredentials, {
        gatewayConnectionService: dependencies.gatewayConnectionService,
        gatewayRoutingService: dependencies.gatewayRoutingService,
        gatewayReadService: dependencies.gatewayReadService,
        keyStore: dependencies.keyStore
      });
    }
  },

  removeCertificates: async (
    pkiSync: TPkiSyncWithCredentials,
    certificateNames: string[],
    dependencies: {
      connectionAccessService: Pick<
        TConnectionAccessService,
        "findById" | "reveal" | "saveRefreshedCredentials" | "revealStored"
      >;
      kmsDataKeyService: TKmsDataKeyService;
      certificateSecretDAL: TPkiSyncCertificateKeyDeps["certificateSecretDAL"];
      kmsKeyService: TPkiSyncCertificateKeyDeps["kmsKeyService"];
      certificateSyncDAL: TCertificateSyncDALFactory;
      certificateDAL: TCertificateDALFactory;
      certificateMap: TCertificateMap;
      removalOptions?: TPkiSyncRemovalOptions;
      pkiSyncDAL: Pick<
        TPkiSyncDALFactory,
        | "find"
        | "findByDestinationAndOrgId"
        | "findWindowsCertificateStoreSyncsHoldingCertificates"
        | "updateDestinationState"
        | "findById"
        | "updateById"
        | "primaryNode"
      >;
      gatewayConnectionService?: Pick<
        TGatewayConnectionService,
        "getPlatformConnectionDetailsByGatewayId" | "withProxy" | "agent"
      >;
      gatewayRoutingService?: Pick<TGatewayRoutingService, "resolveEffectiveGatewayId">;
      gatewayReadService?: Pick<TGatewayReadService, "getGatewayById">;
      keyStore: Pick<TKeyStoreFactory, "getItem" | "setItemWithExpiry">;
      oidcIssuerService: Pick<TOidcIssuerServiceFactory, "signToken">;
      instanceConfigService: TInstanceConfigService;
    }
  ): Promise<void> => {
    switch (pkiSync.destination) {
      case PkiSync.AzureKeyVault: {
        checkPkiSyncDestination(pkiSync, PkiSync.AzureKeyVault as PkiSync);
        const azureKeyVaultPkiSync = azureKeyVaultPkiSyncFactory({
          connectionAccessService: dependencies.connectionAccessService,
          kmsDataKeyService: dependencies.kmsDataKeyService,
          certificateDAL: dependencies.certificateDAL,
          certificateSyncDAL: dependencies.certificateSyncDAL,
          oidcIssuerService: dependencies.oidcIssuerService,
          instanceConfigService: dependencies.instanceConfigService
        });
        await azureKeyVaultPkiSync.removeCertificates(pkiSync, certificateNames, {
          certificateSyncDAL: dependencies.certificateSyncDAL,
          certificateMap: dependencies.certificateMap
        });
        break;
      }
      case PkiSync.AwsCertificateManager: {
        checkPkiSyncDestination(pkiSync, PkiSync.AwsCertificateManager as PkiSync);
        const awsCertificateManagerPkiSync = awsCertificateManagerPkiSyncFactory({
          connectionAccessService: dependencies.connectionAccessService,
          kmsDataKeyService: dependencies.kmsDataKeyService,
          certificateDAL: dependencies.certificateDAL,
          certificateSyncDAL: dependencies.certificateSyncDAL,
          instanceConfigService: dependencies.instanceConfigService
        });
        await awsCertificateManagerPkiSync.removeCertificates(pkiSync, certificateNames, {
          certificateSyncDAL: dependencies.certificateSyncDAL,
          certificateMap: dependencies.certificateMap
        });
        break;
      }
      case PkiSync.AwsSecretsManager: {
        checkPkiSyncDestination(pkiSync, PkiSync.AwsSecretsManager as PkiSync);
        const awsSecretsManagerPkiSync = awsSecretsManagerPkiSyncFactory({
          certificateDAL: dependencies.certificateDAL,
          certificateSyncDAL: dependencies.certificateSyncDAL,
          instanceConfigService: dependencies.instanceConfigService
        });
        await awsSecretsManagerPkiSync.removeCertificates(pkiSync, dependencies.certificateMap);
        break;
      }
      case PkiSync.Chef: {
        checkPkiSyncDestination(pkiSync, PkiSync.Chef as PkiSync);
        const chefPkiSync = chefPkiSyncFactory({
          certificateDAL: dependencies.certificateDAL,
          certificateSyncDAL: dependencies.certificateSyncDAL,
          gatewayConnectionService: dependencies.gatewayConnectionService,
          gatewayRoutingService: dependencies.gatewayRoutingService
        });
        await chefPkiSync.removeCertificates(pkiSync, certificateNames, {
          certificateSyncDAL: dependencies.certificateSyncDAL,
          certificateMap: dependencies.certificateMap
        });
        break;
      }
      case PkiSync.AwsElasticLoadBalancer: {
        checkPkiSyncDestination(pkiSync, PkiSync.AwsElasticLoadBalancer as PkiSync);
        const awsElasticLoadBalancerPkiSync = awsElasticLoadBalancerPkiSyncFactory({
          connectionAccessService: dependencies.connectionAccessService,
          kmsDataKeyService: dependencies.kmsDataKeyService,
          certificateDAL: dependencies.certificateDAL,
          certificateSyncDAL: dependencies.certificateSyncDAL,
          instanceConfigService: dependencies.instanceConfigService
        });
        await awsElasticLoadBalancerPkiSync.removeCertificates(pkiSync, certificateNames, {
          certificateSyncDAL: dependencies.certificateSyncDAL,
          certificateMap: dependencies.certificateMap
        });
        break;
      }
      case PkiSync.CloudflareCustomCertificate: {
        checkPkiSyncDestination(pkiSync, PkiSync.CloudflareCustomCertificate as PkiSync);
        const cloudflareCustomCertificatePkiSync = cloudflareCustomCertificatePkiSyncFactory({
          certificateDAL: dependencies.certificateDAL,
          certificateSyncDAL: dependencies.certificateSyncDAL
        });
        await cloudflareCustomCertificatePkiSync.removeCertificates(pkiSync, certificateNames, {
          certificateSyncDAL: dependencies.certificateSyncDAL,
          certificateMap: dependencies.certificateMap
        });
        break;
      }
      case PkiSync.NetScaler: {
        checkPkiSyncDestination(pkiSync, PkiSync.NetScaler as PkiSync);
        const netScalerPkiSync = netScalerPkiSyncFactory({
          certificateDAL: dependencies.certificateDAL,
          certificateSyncDAL: dependencies.certificateSyncDAL,
          gatewayConnectionService: dependencies.gatewayConnectionService,
          gatewayRoutingService: dependencies.gatewayRoutingService
        });
        await netScalerPkiSync.removeCertificates(pkiSync, certificateNames, {
          certificateSyncDAL: dependencies.certificateSyncDAL,
          certificateMap: dependencies.certificateMap
        });
        break;
      }
      case PkiSync.PaloAltoNetworks:
      case PkiSync.PaloAltoNetworksSslTlsProfile: {
        const paloAltoNetworksPkiSync = paloAltoNetworksPkiSyncFactory({
          certificateDAL: dependencies.certificateDAL,
          certificateSyncDAL: dependencies.certificateSyncDAL,
          gatewayConnectionService: dependencies.gatewayConnectionService,
          gatewayRoutingService: dependencies.gatewayRoutingService
        });
        await paloAltoNetworksPkiSync.removeCertificates(pkiSync, certificateNames, {
          certificateMap: dependencies.certificateMap,
          removalOptions: dependencies.removalOptions
        });
        break;
      }
      case PkiSync.F5BigIp: {
        checkPkiSyncDestination(pkiSync, PkiSync.F5BigIp as PkiSync);
        const f5BigIpPkiSync = f5BigIpPkiSyncFactory({
          certificateDAL: dependencies.certificateDAL,
          certificateSyncDAL: dependencies.certificateSyncDAL,
          gatewayConnectionService: dependencies.gatewayConnectionService,
          gatewayRoutingService: dependencies.gatewayRoutingService
        });
        await f5BigIpPkiSync.removeCertificates(pkiSync, certificateNames, {
          certificateSyncDAL: dependencies.certificateSyncDAL,
          certificateMap: dependencies.certificateMap
        });
        break;
      }
      case PkiSync.KempLoadMaster: {
        checkPkiSyncDestination(pkiSync, PkiSync.KempLoadMaster as PkiSync);
        const kempLoadMasterPkiSync = kempLoadMasterPkiSyncFactory({
          certificateDAL: dependencies.certificateDAL,
          certificateSyncDAL: dependencies.certificateSyncDAL,
          gatewayConnectionService: dependencies.gatewayConnectionService,
          gatewayRoutingService: dependencies.gatewayRoutingService
        });
        await kempLoadMasterPkiSync.removeCertificates(pkiSync, certificateNames, {
          certificateSyncDAL: dependencies.certificateSyncDAL,
          certificateMap: dependencies.certificateMap
        });
        break;
      }
      case PkiSync.Imperva: {
        checkPkiSyncDestination(pkiSync, PkiSync.Imperva as PkiSync);
        const impervaPkiSync = impervaPkiSyncFactory({
          certificateDAL: dependencies.certificateDAL,
          certificateSyncDAL: dependencies.certificateSyncDAL,
          gatewayConnectionService: dependencies.gatewayConnectionService,
          gatewayRoutingService: dependencies.gatewayRoutingService
        });
        await impervaPkiSync.removeCertificates(pkiSync, certificateNames, {
          certificateSyncDAL: dependencies.certificateSyncDAL,
          certificateMap: dependencies.certificateMap
        });
        break;
      }
      case PkiSync.LinuxServer: {
        checkPkiSyncDestination(pkiSync, PkiSync.LinuxServer as PkiSync);
        const linuxServerPkiSync = linuxServerPkiSyncFactory({
          certificateSyncDAL: dependencies.certificateSyncDAL,
          certificateDAL: dependencies.certificateDAL,
          gatewayConnectionService: dependencies.gatewayConnectionService,
          gatewayRoutingService: dependencies.gatewayRoutingService,
          gatewayReadService: dependencies.gatewayReadService,
          keyStore: dependencies.keyStore
        });
        await linuxServerPkiSync.removeCertificates(pkiSync, certificateNames, {
          certificateSyncDAL: dependencies.certificateSyncDAL,
          certificateMap: dependencies.certificateMap
        });
        break;
      }
      case PkiSync.WindowsServer: {
        checkPkiSyncDestination(pkiSync, PkiSync.WindowsServer as PkiSync);
        if (!dependencies.gatewayConnectionService) {
          throw new Error("Windows Server sync requires a gateway to reach the host.");
        }
        const windowsServerPkiSync = windowsServerPkiSyncFactory({
          certificateSyncDAL: dependencies.certificateSyncDAL,
          certificateDAL: dependencies.certificateDAL,
          gatewayConnectionService: dependencies.gatewayConnectionService,
          gatewayRoutingService: dependencies.gatewayRoutingService,
          gatewayReadService: dependencies.gatewayReadService,
          keyStore: dependencies.keyStore
        });
        await windowsServerPkiSync.removeCertificates(pkiSync, certificateNames, {
          certificateMap: dependencies.certificateMap
        });
        break;
      }
      case PkiSync.WindowsCertificateStore: {
        checkPkiSyncDestination(pkiSync, PkiSync.WindowsCertificateStore as PkiSync);
        if (!dependencies.gatewayConnectionService) {
          throw new Error("Windows Server Certificate Store sync requires a gateway to reach the host.");
        }
        await windowsCertificateStorePkiSyncFactory({
          certificateSyncDAL: dependencies.certificateSyncDAL,
          certificateDAL: dependencies.certificateDAL,
          pkiSyncDAL: dependencies.pkiSyncDAL,
          gatewayConnectionService: dependencies.gatewayConnectionService,
          gatewayRoutingService: dependencies.gatewayRoutingService,
          gatewayReadService: dependencies.gatewayReadService,
          keyStore: dependencies.keyStore,
          kmsDataKeyService: dependencies.kmsDataKeyService,
          certificateSecretDAL: dependencies.certificateSecretDAL,
          kmsKeyService: dependencies.kmsKeyService,
          connectionAccessService: dependencies.connectionAccessService
        }).removeCertificates(pkiSync, certificateNames, { certificateMap: dependencies.certificateMap });
        break;
      }
      case PkiSync.NutanixPrismCentral: {
        throw new PkiSyncError({
          shouldRetry: false,
          message: "Nutanix Prism Central does not support removing certificates"
        });
      }
      case PkiSync.GcpCertificateManager: {
        checkPkiSyncDestination(pkiSync, PkiSync.GcpCertificateManager as PkiSync);
        const gcpCertificateManagerPkiSync = gcpCertificateManagerPkiSyncFactory({
          certificateDAL: dependencies.certificateDAL,
          certificateSyncDAL: dependencies.certificateSyncDAL,
          gcpAuthDeps: {
            connectionAccessService: dependencies.connectionAccessService,
            kmsDataKeyService: dependencies.kmsDataKeyService,
            oidcIssuerService: dependencies.oidcIssuerService,
            instanceConfigService: dependencies.instanceConfigService
          }
        });
        await gcpCertificateManagerPkiSync.removeCertificates(pkiSync, certificateNames, {
          certificateSyncDAL: dependencies.certificateSyncDAL,
          certificateMap: dependencies.certificateMap
        });
        break;
      }
      default:
        throw new Error(`Unsupported certificate sync destination: ${String(pkiSync.destination)}`);
    }
  }
};

type TPkiSyncCertificateCap = { cap: number; reason: (resultingCertificateCount: number) => string };

const getPkiSyncCertificateCaps = (
  destination: PkiSync,
  syncOptions: Record<string, unknown> | undefined,
  destinationConfig: Record<string, unknown> | undefined
): TPkiSyncCertificateCap[] => {
  const caps: TPkiSyncCertificateCap[] = [];

  const destinationMax = getPkiSyncMaxCertificates(destination);
  if (destinationMax !== undefined) {
    caps.push({
      cap: destinationMax,
      reason: () =>
        `${PKI_SYNC_NAME_MAP[destination]} certificate sync supports at most ${destinationMax} certificate${
          destinationMax === 1 ? "" : "s"
        }`
    });
  }

  if (!certificateNameSchemaAllowsMultipleCertificates(syncOptions?.certificateNameSchema as string | undefined)) {
    caps.push({
      cap: 1,
      reason: () =>
        "This certificate sync's certificate name schema has no placeholder, so it holds only one certificate. Add {{certificateId}} or {{commonName}} to hold more."
    });
  }

  [
    { kind: HostCommandKind.HealthCheck, command: getHealthCheckCommand(syncOptions) },
    { kind: HostCommandKind.PostSync, command: getPostSyncCommand(syncOptions) }
  ].forEach(({ kind, command }) => {
    const singleCertificateVariables = findSingleCertificateHostCommandVariables(command);

    if (singleCertificateVariables.length > 0) {
      const everyCertificateVariables = [
        HostCommandVariable.CertificateFiles,
        HostCommandVariable.CertificateDirectory
      ].filter((variable) => isHostCommandVariableAvailable(destination, variable));
      const advice = everyCertificateVariables.length
        ? `Use ${everyCertificateVariables.map((variable) => `{{${variable}}}`).join(" or ")} to write a command that covers every certificate in the run.`
        : "Remove it, or link a single certificate.";
      caps.push({
        cap: 1,
        reason: () =>
          `This sync's ${kind} uses ${formatHostCommandVariables(
            singleCertificateVariables
          )}. A variable that names one certificate can only be used on a sync with a single certificate linked. ${advice}`
      });
    }
  });

  if (destination === PkiSync.WindowsCertificateStore) {
    const bindings = WindowsIisBindingSchema.array().safeParse(syncOptions?.iisBindings ?? []);
    if (bindings.success && bindings.data.length > 0) {
      caps.push({ cap: 1, reason: () => ONE_CERTIFICATE_WITH_BINDINGS_MESSAGE });
    }
  }

  if (destination === PkiSync.GcpCertificateManager) {
    const gcpConfig = destinationConfig as TGcpCertificateManagerPkiSyncConfig | undefined;
    if (gcpConfig?.certificateMapBinding?.certificateMap) {
      caps.push({
        cap: GCP_MAX_CERTIFICATES_PER_MAP_ENTRY,
        reason: (resultingCertificateCount) =>
          buildGcpTooManyCertificatesMessage(gcpConfig.certificateMapBinding!.certificateMap, resultingCertificateCount)
      });
    }
  }

  return caps;
};

export const getPkiSyncCertificateCap = (
  destination: PkiSync,
  syncOptions: Record<string, unknown> | undefined,
  destinationConfig: Record<string, unknown> | undefined
): number | undefined => {
  const caps = getPkiSyncCertificateCaps(destination, syncOptions, destinationConfig);
  return caps.length ? Math.min(...caps.map(({ cap }) => cap)) : undefined;
};

export const assertPkiSyncCertificateCapsAllowCount = (
  destination: PkiSync,
  syncOptions: Record<string, unknown> | undefined,
  destinationConfig: Record<string, unknown> | undefined,
  resultingCertificateCount: number
) => {
  const exceeded = getPkiSyncCertificateCaps(destination, syncOptions, destinationConfig).find(
    ({ cap }) => resultingCertificateCount > cap
  );

  if (exceeded) throw new BadRequestError({ message: exceeded.reason(resultingCertificateCount) });
};

// Only a live certificate counts against a sync's certificate cap: a renewed, revoked or expired certificate the sync
// still lists until its copy is deleted is never synced again.
export const countLivePkiSyncCertificates = async (
  certificateIds: string[],
  certificateDAL: Pick<TCertificateDALFactory, "findActiveCertificatesByIds" | "primaryNode">
) => (await certificateDAL.findActiveCertificatesByIds(certificateIds, certificateDAL.primaryNode())).length;

export const assertPkiSyncLinkedCertificatesFitCaps = async (
  pkiSync: {
    id: string;
    destination: PkiSync;
    syncOptions: Record<string, unknown> | undefined;
    destinationConfig: Record<string, unknown> | undefined;
  },
  {
    certificateSyncDAL,
    certificateDAL
  }: {
    certificateSyncDAL: Pick<TCertificateSyncDALFactory, "findCertificateIdsByPkiSyncId">;
    certificateDAL: Pick<TCertificateDALFactory, "findActiveCertificatesByIds" | "primaryNode">;
  }
) => {
  const linkedIds = await certificateSyncDAL.findCertificateIdsByPkiSyncId(pkiSync.id, certificateDAL.primaryNode());
  assertPkiSyncCertificateCapsAllowCount(
    pkiSync.destination,
    pkiSync.syncOptions,
    pkiSync.destinationConfig,
    await countLivePkiSyncCertificates(linkedIds, certificateDAL)
  );
};

export const assertPkiSyncCanHoldCertificateCount = (
  destination: PkiSync,
  syncOptions: Record<string, unknown> | undefined,
  destinationConfig: Record<string, unknown> | undefined,
  resultingCertificateCount: number
) => assertPkiSyncCertificateCapsAllowCount(destination, syncOptions, destinationConfig, resultingCertificateCount);

const PKI_SYNC_FILTER_LABELS: Record<TPkiSyncFilterKind, string> = {
  profileIds: "certificate profile",
  certificateOrderIds: "certificate order",
  metadata: "metadata"
};

export const assertFiltersCannotExceedCertificateCap = (
  destination: PkiSync,
  syncOptions: Record<string, unknown> | undefined,
  destinationConfig: Record<string, unknown> | undefined,
  filters: TPkiSyncFilters | null | undefined
) => {
  const cap = getPkiSyncCertificateCap(destination, syncOptions, destinationConfig);
  if (cap === undefined) return;
  if (!hasAnyPkiSyncFilter(filters)) return;

  const noun = `${cap} certificate${cap === 1 ? "" : "s"}`;

  const growableKinds = PKI_SYNC_FILTER_KINDS.filter(
    (kind) => kind !== "certificateOrderIds" && filters?.[kind] !== undefined
  );

  if (growableKinds.length > 0) {
    throw new BadRequestError({
      message: `This certificate sync holds at most ${noun}, so it only accepts a certificate order filter. Remove the ${growableKinds
        .map((kind) => PKI_SYNC_FILTER_LABELS[kind])
        .join(" and ")} filter.`
    });
  }

  const orders = filters?.certificateOrderIds ?? [];
  if (orders.length > cap) {
    throw new BadRequestError({
      message: `This certificate sync holds at most ${noun}, so its filter can name at most ${cap} certificate order${
        cap === 1 ? "" : "s"
      }. It names ${orders.length}.`
    });
  }
};
