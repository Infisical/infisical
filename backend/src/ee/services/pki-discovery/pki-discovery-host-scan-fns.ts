import * as x509 from "@peculiar/x509";
import { Knex } from "knex";
import net from "net";
import pLimit from "p-limit";
import { z } from "zod";

import { TPkiDiscoveryConfigs } from "@app/db/schemas";
import { DomainError } from "@app/domains/lib/errors";
import {
  TConnectionAccessService,
  AppConnectionProvider,
  APP_CONNECTION_NAME_MAP,
  toSshExecCredentials,
  TSshConnectionConfig
} from "@app/domains/platform/app-connections/ce/module";
import {
  GatewayProxyProtocol,
  getMissingGatewayMessage,
  TCertificateScanRequest,
  TGatewayConnectionService,
  TGatewayReadService,
  TGatewayRoutingService
} from "@app/domains/platform/gateway/ce/module";
import { TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";
import { TKmsDataKeyService, TKmsKeyService } from "@app/domains/platform/kms-core/ce/module";
import { EventType, TAuditLogServiceFactory } from "@app/ee/services/audit-log/audit-log-types";
import { ActorType } from "@app/lib/auth/actor-types";
import { delay } from "@app/lib/delay";
import { DatabaseErrorCode } from "@app/lib/error-codes";
import { BadRequestError, GatewayTransportError, NotFoundError } from "@app/lib/errors";
import { isBadRequestError, isNotFoundError } from "@app/lib/errors/guards";
import { hasPostgresErrorCode } from "@app/lib/errors/postgres";
import { asNonSharedBuffer } from "@app/lib/fn";
import { logger } from "@app/lib/logger";
import { verifyHostInputValidity } from "@app/lib/validator/validate-host";
import { TCertificateBodyDALFactory } from "@app/services/certificate/certificate-body-dal";
import { TCertificateDALFactory } from "@app/services/certificate/certificate-dal";
import { PKI_SYNC_CONNECTION_LOCK_RETRY } from "@app/services/pki-sync/pki-sync-enums";
import { TProjectDALFactory } from "@app/services/project/project-dal";
import { TTelemetryServiceFactory } from "@app/services/telemetry/telemetry-service";

import { TPkiCertificateInstallationCertDALFactory } from "./pki-certificate-installation-cert-dal";
import { TPkiCertificateInstallationDALFactory } from "./pki-certificate-installation-dal";
import { TPkiDiscoveryConfigDALFactory } from "./pki-discovery-config-dal";
import {
  computeCertFingerprint,
  computeLocationFingerprint,
  listItems,
  parseCertificateDer
} from "./pki-discovery-fns";
import {
  buildHostInstallationName,
  CertificateScanResponseSchema,
  describeCertificateScanFailure,
  hostConnectionWithoutGatewayMessage,
  normalizeHostIdentifier,
  planHostFileImport,
  isHostReadInPart,
  summarizeHostScanIssues,
  TCertificateScanFile,
  TCertificateScanResponse
} from "./pki-discovery-host-fns";
import { TPkiDiscoveryInstallationDALFactory } from "./pki-discovery-installation-dal";
import { TCertificateRevocation, TRevocationAnnouncementDeps } from "./pki-discovery-revocation-fns";
import {
  canSaveLater,
  processDiscoveredCertificate,
  TCertificateSaveOutcome,
  TKmsEncryptor,
  TSavedItem,
  unsavedIssue
} from "./pki-discovery-scan-fns";
import { TPkiDiscoveryScanHistoryDALFactory } from "./pki-discovery-scan-history-dal";
import {
  discardScanRunIfDeleted,
  finishScanRun,
  sendScanCompletedTelemetry,
  PkiDiscoveryScannedTargetStatus,
  startScanRun,
  TPkiDiscoveryScannedTarget
} from "./pki-discovery-scan-run-fns";
import { LinuxServerTargetConfigSchema } from "./pki-discovery-schemas";
import {
  HostFileImportAction,
  PkiDiscoveryScanStatus,
  PkiDiscoveryType,
  PkiInstallationLocationType,
  PkiInstallationType,
  PkiKeystoreStatus,
  TLinuxServerTargetConfig,
  TPkiInstallationLocationDetails,
  TPkiInstallationMetadata
} from "./pki-discovery-types";
import { createPkiInstallationCredentialsDecryptor } from "./pki-installation-credentials-fns";

const HOST_CONCURRENCY = 8;
const BYTES_PER_KB = 1024;
const UNEXPECTED_HOST_SCAN_ERROR = "The scan failed unexpectedly. The next scan checks it again.";

export type THostScanDeps = {
  pkiDiscoveryConfigDAL: TPkiDiscoveryConfigDALFactory;
  pkiDiscoveryScanHistoryDAL: TPkiDiscoveryScanHistoryDALFactory;
  pkiCertificateInstallationDAL: TPkiCertificateInstallationDALFactory;
  pkiDiscoveryInstallationDAL: TPkiDiscoveryInstallationDALFactory;
  pkiCertificateInstallationCertDAL: TPkiCertificateInstallationCertDALFactory;
  certificateDAL: TCertificateDALFactory;
  certificateBodyDAL: TCertificateBodyDALFactory;
  projectDAL: Pick<TProjectDALFactory, "findById">;
  kmsDataKeyService: TKmsDataKeyService;
  kmsKeyService: TKmsKeyService;
  connectionAccessService: Pick<
    TConnectionAccessService,
    "findById" | "findByIds" | "reveal" | "tryClaimJobSlot" | "releaseJobSlot" | "renewJobSlot"
  >;
  instanceConfigService: TInstanceConfigService;
  gatewayConnectionService: Pick<
    TGatewayConnectionService,
    "getPlatformConnectionDetailsByGatewayId" | "withProxy" | "agent"
  >;
  gatewayReadService: Pick<TGatewayReadService, "findGatewayById">;
  gatewayRoutingService: Pick<TGatewayRoutingService, "selectGatewayFromPool">;
  telemetryService: Pick<TTelemetryServiceFactory, "sendPostHogEvents">;
  auditLogService: Pick<TAuditLogServiceFactory, "createAuditLog">;
} & TRevocationAnnouncementDeps;

type TResolvedHost = {
  connectionId: string;
  hostIdentifier: string;
  hostAddress: string;
  targetHost: string;
  targetPort: number;
  gatewayId: string;
  gatewayName: string;
  fingerprintGatewayKey: string;
  credentials: ReturnType<typeof toSshExecCredentials>;
};

type TScannedHost = TResolvedHost & { hostname: string };

type TKeystorePassword = TCertificateScanRequest["keystorePasswords"][number];

const derToPem = (der: Buffer) => new x509.X509Certificate(asNonSharedBuffer(der)).toString("pem");

export enum HostScanCapability {
  CertificateScan = "certificateScan",
  WindowsCertificateScan = "windowsCertificateScan",
  KubernetesCertificateScan = "kubernetesCertificateScan"
}

const hasCapability = (capabilities: unknown, capability: HostScanCapability) =>
  (capabilities as Record<string, unknown> | null)?.[capability] === true;

export const toHostScanErrorMessage = (error: unknown, logContext: string): string => {
  if (error instanceof GatewayTransportError) {
    logger.warn(`${logContext} [error=${error.message}]`);
    return "Could not reach the gateway through its relay. Check that the gateway and its relay are running.";
  }
  if (isBadRequestError(error) || isNotFoundError(error) || error instanceof DomainError) {
    logger.warn(`${logContext} [error=${error.message}]`);
    return error.message;
  }
  logger.error(error, logContext);
  return UNEXPECTED_HOST_SCAN_ERROR;
};

export type TAppConnectionRow = Awaited<ReturnType<THostScanDeps["connectionAccessService"]["findById"]>>;

export type TScanGateway = { gatewayId: string; gatewayName: string; fingerprintGatewayKey: string };

export type THostScanRunsOn = { kind: "gateway"; capability: HostScanCapability } | { kind: "backend" };

export type THostScanType = {
  discoveryType: PkiDiscoveryType;
  label: string;
  app: AppConnectionProvider;
  runsOn: THostScanRunsOn;
};

export type TGatewayScanType = THostScanType & { runsOn: Extract<THostScanRunsOn, { kind: "gateway" }> };

export const isGatewayScanType = <T extends THostScanType>(type: T): type is T & TGatewayScanType =>
  type.runsOn.kind === "gateway";

const connectionKindOf = (app: AppConnectionProvider) => APP_CONNECTION_NAME_MAP[app];

const selectScanGateway = async (
  connection: { name: string; gatewayId?: string | null; gatewayPoolId?: string | null },
  type: TGatewayScanType,
  deps: THostScanDeps
): Promise<TScanGateway> => {
  const { capability } = type.runsOn;
  if (connection.gatewayPoolId) {
    const selected = await deps.gatewayRoutingService.selectGatewayFromPool({
      poolId: connection.gatewayPoolId,
      filter: (gateway) => hasCapability(gateway.capabilities, capability),
      unavailableMessage:
        "No healthy gateway in the connection's pool supports certificate scanning. Update the pool's gateways to the latest version."
    });
    return { gatewayId: selected.id, gatewayName: selected.name, fingerprintGatewayKey: connection.gatewayPoolId };
  }
  const gateway = await deps.gatewayReadService.findGatewayById({ gatewayId: connection.gatewayId as string });
  if (!gateway) {
    throw new BadRequestError({
      message: `The gateway of ${connectionKindOf(type.app)} connection '${connection.name}' no longer exists`
    });
  }
  if (!hasCapability(gateway.capabilities, capability)) {
    throw new BadRequestError({
      message: `Gateway '${gateway.name}' is too old for certificate scanning. Update it to the latest version.`
    });
  }
  return { gatewayId: gateway.id, gatewayName: gateway.name, fingerprintGatewayKey: gateway.id };
};

export const resolveScanConnection = async <TCredentials>(
  connection: TAppConnectionRow | undefined,
  orgId: string,
  type: TGatewayScanType,
  deps: THostScanDeps
) => {
  const isUsable = (c: { orgId: string; app: string } | null | undefined) => c?.orgId === orgId && c.app === type.app;
  const missingConnection = () =>
    new BadRequestError({ message: `The ${connectionKindOf(type.app)} connection no longer exists` });
  if (!connection || !isUsable(connection)) throw missingConnection();

  // Route and credentials come from one read: the scan's cached row can name a gateway the credentials weren't set for.
  const revealed = await deps.connectionAccessService.reveal(connection.id);
  if (!revealed || !isUsable(revealed)) throw missingConnection();
  if (!revealed.gatewayId && !revealed.gatewayPoolId) {
    throw new BadRequestError({ message: hostConnectionWithoutGatewayMessage(type, revealed.name) });
  }

  const credentials = revealed.credentials as unknown as TCredentials;
  const gateway = await selectScanGateway(revealed, type, deps);

  return { connection: revealed, credentials, gateway };
};

export const resolveHostConnection = async <TCredentials extends { host: string }>(
  connection: TAppConnectionRow | undefined,
  orgId: string,
  type: TGatewayScanType,
  deps: THostScanDeps
) => {
  const resolved = await resolveScanConnection<TCredentials>(connection, orgId, type, deps);

  const [targetHost] = await verifyHostInputValidity({
    host: resolved.credentials.host,
    isGateway: true,
    isDynamicSecret: false
  });

  return { ...resolved, targetHost };
};

const LINUX_SERVER_SCAN_TYPE: TGatewayScanType = {
  discoveryType: PkiDiscoveryType.LinuxServer,
  label: "Linux Server",
  app: AppConnectionProvider.SSH,
  runsOn: { kind: "gateway", capability: HostScanCapability.CertificateScan }
};

export const resolveHost = async (connection: TAppConnectionRow | undefined, orgId: string, deps: THostScanDeps) => {
  const resolved = await resolveHostConnection<TSshConnectionConfig["credentials"]>(
    connection,
    orgId,
    LINUX_SERVER_SCAN_TYPE,
    deps
  );
  const { credentials } = resolved;

  const config = {
    method: resolved.connection.method,
    app: resolved.connection.app,
    credentials,
    gatewayId: resolved.connection.gatewayId,
    gatewayPoolId: resolved.connection.gatewayPoolId,
    orgId: resolved.connection.orgId
  } as TSshConnectionConfig;

  return {
    ...resolved.gateway,
    connectionId: resolved.connection.id,
    hostIdentifier: normalizeHostIdentifier(credentials.host, credentials.port),
    hostAddress: credentials.host.trim().toLowerCase(),
    targetHost: resolved.targetHost,
    targetPort: credentials.port,
    credentials: toSshExecCredentials(config)
  } satisfies TResolvedHost;
};

export const loadKeystorePasswords = async (projectId: string, host: TResolvedHost, deps: THostScanDeps) => {
  const rows = await deps.pkiCertificateInstallationDAL.findKeystoreCredentialsByHost(
    projectId,
    host.hostIdentifier,
    deps.pkiCertificateInstallationDAL.primaryNode()
  );
  const passwords: TKeystorePassword[] = [];
  const installationsOnThisHost = rows.filter(
    (row) =>
      row.locationFingerprint ===
      computeLocationFingerprint(
        PkiInstallationLocationType.Keystore,
        {
          hostIdentifier: host.hostIdentifier,
          filePath: (row.locationDetails as TPkiInstallationLocationDetails).filePath
        },
        host.fingerprintGatewayKey
      )
  );
  if (installationsOnThisHost.length === 0) return passwords;
  const decrypt = await createPkiInstallationCredentialsDecryptor({
    projectId,
    kmsDataKeyService: deps.kmsDataKeyService
  });
  installationsOnThisHost.forEach((row) => {
    const { filePath } = row.locationDetails as TPkiInstallationLocationDetails;
    if (!row.encryptedCredentials || !filePath) return;
    const { keystorePassword } = decrypt(row.encryptedCredentials);
    if (keystorePassword !== undefined) passwords.push({ path: filePath, password: keystorePassword });
  });
  return passwords;
};

const admitConnectionScanSlot = async (connectionId: string, deps: THostScanDeps): Promise<boolean> => {
  const { retryCount, retryDelay, retryJitter } = PKI_SYNC_CONNECTION_LOCK_RETRY;
  for (let attempt = 0; attempt <= retryCount; attempt += 1) {
    // eslint-disable-next-line no-await-in-loop
    if (attempt > 0) await delay(retryDelay + Math.random() * retryJitter);
    // eslint-disable-next-line no-await-in-loop
    if (await deps.connectionAccessService.tryClaimJobSlot(connectionId)) return true;
  }
  return false;
};

type TGatewayScanTarget = TScanGateway & { connectionId: string; targetHost: string; targetPort: number };

type TGatewayScanFailure = { ok: false; status: number; kind?: string | null };

export const runGatewayScan = async <TFailure extends TGatewayScanFailure, TResult>(
  host: TGatewayScanTarget,
  {
    protocol,
    call,
    describeFailure,
    schema,
    logLabel
  }: {
    protocol: GatewayProxyProtocol;
    call: (port: number) => Promise<{ ok: true; result: unknown } | TFailure>;
    describeFailure: (failure: TFailure) => string;
    schema: z.ZodType<TResult, z.ZodTypeDef, unknown>;
    logLabel: string;
  },
  deps: THostScanDeps
): Promise<TResult> => {
  const connectionDetails = await deps.gatewayConnectionService.getPlatformConnectionDetailsByGatewayId({
    gatewayId: host.gatewayId,
    targetHost: host.targetHost,
    targetPort: host.targetPort
  });
  if (!connectionDetails) {
    throw new NotFoundError({ message: getMissingGatewayMessage(host.gatewayId) });
  }

  let response: { ok: true; result: unknown } | TFailure;
  try {
    response = await deps.gatewayConnectionService.withProxy(call, { protocol, longLived: true, ...connectionDetails });
  } catch (error) {
    if (error instanceof GatewayTransportError) throw error;
    logger.warn(
      `${logLabel} transport failed [connectionId=${host.connectionId}] [gatewayId=${host.gatewayId}] [error=${error instanceof Error ? error.message : String(error)}]`
    );
    throw new BadRequestError({
      message:
        "The connection to the gateway dropped during the scan. Check that the gateway and its relay are running. The next scan checks it again."
    });
  }

  if (!response.ok) {
    // The gateway's own error text is left out: a gateway can echo back the credentials it was sent.
    logger.warn(
      `${logLabel} RPC failed [connectionId=${host.connectionId}] [gatewayId=${host.gatewayId}] [status=${response.status}] [kind=${response.kind ?? "none"}]`
    );
    throw new BadRequestError({ message: describeFailure(response) });
  }
  const parsed = schema.safeParse(response.result);
  if (!parsed.success) {
    logger.warn(
      { issues: parsed.error.issues },
      `${logLabel} result did not match the expected shape [connectionId=${host.connectionId}] [gatewayId=${host.gatewayId}]`
    );
    throw new BadRequestError({ message: "The gateway returned a scan result that could not be read" });
  }
  return parsed.data;
};

const runCertificateScan = (
  host: TResolvedHost,
  request: TCertificateScanRequest,
  deps: THostScanDeps
): Promise<TCertificateScanResponse> =>
  runGatewayScan(
    host,
    {
      protocol: GatewayProxyProtocol.Discovery,
      call: (port) =>
        deps.gatewayConnectionService.agent.certificateScan({ port, credentials: host.credentials, request }),
      describeFailure: (failure) => describeCertificateScanFailure(failure, host.gatewayName),
      schema: CertificateScanResponseSchema,
      logLabel: "Certificate scan"
    },
    deps
  );

// A third of the slot's 15-minute TTL, so one failed renewal still leaves time for the next.
export const CONNECTION_SCAN_SLOT_RENEW_INTERVAL_MS = 5 * 60 * 1000;

export const withConnectionScanSlot = async <T>(
  connectionId: string,
  app: AppConnectionProvider,
  deps: THostScanDeps,
  fn: () => Promise<T>
): Promise<T> => {
  if (!(await admitConnectionScanSlot(connectionId, deps))) {
    throw new BadRequestError({
      message: `The ${connectionKindOf(app)} connection is busy with other jobs. The next scan uses it again.`
    });
  }
  let renewal: Promise<void> | undefined;
  const renewTimer = setInterval(() => {
    renewal = deps.connectionAccessService
      .renewJobSlot(connectionId)
      .then((renewed) => {
        if (!renewed) {
          logger.warn(`The connection scan slot expired before it was renewed [connectionId=${connectionId}]`);
        }
      })
      .catch((error: unknown) =>
        logger.error(error, `Failed to renew the connection scan slot [connectionId=${connectionId}]`)
      );
  }, CONNECTION_SCAN_SLOT_RENEW_INTERVAL_MS);
  renewTimer.unref();
  try {
    return await fn();
  } finally {
    clearInterval(renewTimer);
    await renewal;
    await deps.connectionAccessService
      .releaseJobSlot(connectionId)
      .catch((error: unknown) =>
        logger.error(error, `Failed to release the connection scan slot [connectionId=${connectionId}]`)
      );
  }
};

export const scanHost = (
  host: TResolvedHost,
  request: TCertificateScanRequest,
  deps: THostScanDeps
): Promise<TCertificateScanResponse> =>
  withConnectionScanSlot(host.connectionId, AppConnectionProvider.SSH, deps, () =>
    runCertificateScan(host, request, deps)
  );

// A leaf that could not be parsed is `unreadable`, and no later attempt changes that.
export type TCertificateImportOutcome = TCertificateSaveOutcome | { kind: "unreadable" };
type TSettledImport = Exclude<TCertificateImportOutcome, { kind: "notSaved" }>;

export type TWriteContext = {
  projectId: string;
  discoveryId?: string;
  scanTime: Date;
  importStandaloneCaCertificates: boolean;
  kmsEncryptor: TKmsEncryptor;
  // Only settled outcomes are kept, so a certificate whose save failed for a temporary reason (`notSaved`) is tried
  // again the next time the scan meets it. Keyed by the leaf's DER fingerprint, since the same certificate met on
  // another host, secret or region arrives in a different Buffer; importsByLeaf saves hashing a repeated Buffer.
  importsByFingerprint: Map<string, TSettledImport>;
  importsByLeaf?: WeakMap<Buffer, TSettledImport>;
  targetInstallationId?: string;
};

const findTargetInstallation = (ctx: TWriteContext, fingerprint: string, deps: THostScanDeps, tx: Knex) =>
  ctx.targetInstallationId
    ? deps.pkiCertificateInstallationDAL.findById(ctx.targetInstallationId, tx)
    : deps.pkiCertificateInstallationDAL.findByFingerprint(ctx.projectId, fingerprint, tx);

const buildHostLocationDetails = (host: TScannedHost, file: TCertificateScanFile): TPkiInstallationLocationDetails => ({
  hostIdentifier: host.hostIdentifier,
  filePath: file.realPath,
  connectionId: host.connectionId,
  ...(net.isIP(host.hostAddress) !== 0 && { ipAddress: host.hostAddress }),
  ...(host.hostname && { hostname: host.hostname }),
  ...(file.format && { format: file.format }),
  gatewayName: host.gatewayName
});

export const importCertificateChain = async (
  chain: Buffer[],
  discoveryMetadata: Record<string, string | undefined>,
  ctx: TWriteContext,
  deps: THostScanDeps,
  // Only for a certificate this call inserts; one already in the inventory is left as it is.
  revocation?: TCertificateRevocation
): Promise<TCertificateImportOutcome> => {
  const [leaf] = chain;
  const known = ctx.importsByLeaf?.get(leaf);
  if (known) return known;
  const fingerprint = computeCertFingerprint(leaf);
  const settle = (outcome: TSettledImport) => {
    ctx.importsByLeaf?.set(leaf, outcome);
    ctx.importsByFingerprint.set(fingerprint, outcome);
    return outcome;
  };
  const knownByFingerprint = ctx.importsByFingerprint.get(fingerprint);
  if (knownByFingerprint) return settle(knownByFingerprint);
  const parsed = parseCertificateDer(leaf);
  if (!parsed) return settle({ kind: "unreadable" });
  parsed.pemChain = [...parsed.pemChain, ...chain.slice(1).map(derToPem)];
  const outcome = await processDiscoveredCertificate(
    parsed,
    ctx.projectId,
    {
      certificateDAL: deps.certificateDAL,
      certificateBodyDAL: deps.certificateBodyDAL,
      kmsEncryptor: ctx.kmsEncryptor
    },
    {
      discoveredBy: ctx.discoveryId,
      ...discoveryMetadata,
      discoveredAt: ctx.scanTime.toISOString(),
      issuerCommonName: parsed.issuerCommonName,
      issuerOrganization: parsed.issuerOrganization
    },
    revocation
  );
  if (outcome.kind === "notSaved") return outcome;
  // Two writes of this scan can meet over one new certificate. The one that inserted it keeps the entry, whichever
  // settles first, so the scan still knows it inserted the certificate.
  const inserted = outcome.kind === "imported" && outcome.insertedStatus !== null;
  return settle(inserted ? outcome : (ctx.importsByFingerprint.get(fingerprint) ?? outcome));
};

export const importCertificateChains = async (
  chains: Buffer[][],
  discoveryMetadata: Record<string, string | undefined>,
  ctx: TWriteContext,
  deps: THostScanDeps
) => {
  const certificateIds: string[] = [];
  let hasUnsaved = false;
  for (const chain of chains) {
    // eslint-disable-next-line no-await-in-loop
    const outcome = await importCertificateChain(chain, discoveryMetadata, ctx, deps);
    if (canSaveLater(outcome)) hasUnsaved = true;
    if (outcome.kind === "imported") certificateIds.push(outcome.certificateId);
  }
  return { certificateIds, hasUnsaved };
};

export const upsertInstallationWithLinks = async (
  {
    fingerprint,
    locationType,
    locationDetails,
    name,
    installationType = PkiInstallationType.Server,
    keystoreStatus,
    certificateIds,
    refreshOnly,
    replaceCertificateLinks = false,
    linksAccumulate = true,
    isGeneratedName
  }: {
    fingerprint: string;
    locationType: PkiInstallationLocationType;
    locationDetails: TPkiInstallationLocationDetails;
    name: string | null;
    installationType?: PkiInstallationType;
    keystoreStatus?: PkiKeystoreStatus;
    certificateIds: string[];
    refreshOnly: boolean;
    // For a location read whole, where certificateIds is everything it holds now.
    replaceCertificateLinks?: boolean;
    // Whether the location type keeps every certificate any scan found there (files and stores), rather than only what
    // the latest scan read (Kubernetes secrets). Unlike replaceCertificateLinks, it doesn't depend on this read.
    linksAccumulate?: boolean;
    // Says whether a stored name is one a scan generated, so it is replaced with `name` instead of kept.
    isGeneratedName?: (stored: {
      name: string | null;
      locationDetails: TPkiInstallationLocationDetails | null;
    }) => boolean;
  },
  ctx: TWriteContext,
  deps: THostScanDeps
) =>
  deps.pkiDiscoveryConfigDAL.transaction(async (tx) => {
    // Returns false when the job is gone, so the caller reports no installation.
    const linkToJob = async (installationId: string) =>
      !ctx.discoveryId ||
      Boolean(await deps.pkiDiscoveryInstallationDAL.upsertLink(ctx.discoveryId, installationId, ctx.scanTime, tx));
    const addCertificateLinks = async (installationId: string) => {
      for (const certificateId of certificateIds) {
        // eslint-disable-next-line no-await-in-loop
        await deps.pkiCertificateInstallationCertDAL.upsertCertLink(
          installationId,
          certificateId,
          { lastSeenAt: ctx.scanTime },
          tx
        );
      }
    };
    // A scan that started later already wrote this location, and its read is the newer one, so the installation keeps
    // it. Where links accumulate, this scan still adds the certificates it found, because a job with other settings can
    // find more. Elsewhere the newer scan's links are kept, even when this scan imported only some certificates.
    const writeBehindNewerScan = async (installationId: string) => {
      if (!(await linkToJob(installationId))) return undefined;
      if (linksAccumulate) await addCertificateLinks(installationId);
      return installationId;
    };
    const isBehindNewerScan = (existing: { lastSeenAt: Date }) => new Date(existing.lastSeenAt) > ctx.scanTime;

    let installation = await findTargetInstallation(ctx, fingerprint, deps, tx);
    if (!installation && refreshOnly) return undefined;
    if (installation && isBehindNewerScan(installation)) return writeBehindNewerScan(installation.id);
    const refreshedName = (existing: NonNullable<typeof installation>) =>
      isGeneratedName?.({
        name: existing.name ?? null,
        locationDetails: (existing.locationDetails as TPkiInstallationLocationDetails | null) ?? null
      })
        ? { name }
        : {};
    const previousMetadata = (installation?.metadata as TPkiInstallationMetadata | null) ?? {};
    const previousReadAt = previousMetadata.lastReadAt ? new Date(previousMetadata.lastReadAt) : null;
    const supersededByNewerRead = previousReadAt !== null && previousReadAt > ctx.scanTime;
    const metadata: TPkiInstallationMetadata = supersededByNewerRead
      ? { ...previousMetadata, lastCheckedAt: new Date().toISOString() }
      : {
          ...previousMetadata,
          ...(keystoreStatus && { keystoreStatus }),
          ...(keystoreStatus === PkiKeystoreStatus.Readable && { lastReadAt: ctx.scanTime.toISOString() }),
          lastCheckedAt: new Date().toISOString(),
          lastError: undefined
        };
    // The read above can be stale by the time of the write, so the update checks again against the row itself.
    const updateUnlessNewer = (existing: NonNullable<typeof installation>) =>
      deps.pkiCertificateInstallationDAL.updateUnlessSeenAfter(
        existing.id,
        ctx.scanTime,
        { lastSeenAt: ctx.scanTime, locationDetails, locationType, metadata, ...refreshedName(existing) },
        tx
      );

    if (!installation) {
      try {
        installation = await tx.transaction((sp) =>
          deps.pkiCertificateInstallationDAL.create(
            {
              projectId: ctx.projectId,
              locationType,
              locationDetails,
              locationFingerprint: fingerprint,
              name,
              type: installationType,
              metadata,
              lastSeenAt: ctx.scanTime
            },
            sp
          )
        );
      } catch (error) {
        if (!hasPostgresErrorCode(error, DatabaseErrorCode.UniqueViolation)) throw error;
        installation = await findTargetInstallation(ctx, fingerprint, deps, tx);
        if (!installation) throw error;
        if (!(await updateUnlessNewer(installation))) return writeBehindNewerScan(installation.id);
      }
    } else if (!(await updateUnlessNewer(installation))) {
      return writeBehindNewerScan(installation.id);
    }

    if (!(await linkToJob(installation.id))) return undefined;
    await addCertificateLinks(installation.id);
    // The update holds the installation's row lock until commit, so no other scan writes links in between.
    if (replaceCertificateLinks) {
      await deps.pkiCertificateInstallationCertDAL.deleteLinksNotIn(installation.id, certificateIds, tx);
    }
    return installation.id;
  });

export const writeHostFile = async (
  host: TScannedHost,
  file: TCertificateScanFile,
  ctx: TWriteContext,
  deps: THostScanDeps
): Promise<TSavedItem> => {
  const plan = planHostFileImport(file, { importStandaloneCaCertificates: ctx.importStandaloneCaCertificates });
  if (plan.action === HostFileImportAction.Skip) return { certificateIds: [], hasUnsaved: false };

  const fingerprint = computeLocationFingerprint(
    plan.locationType,
    { hostIdentifier: host.hostIdentifier, filePath: file.realPath },
    host.fingerprintGatewayKey
  );

  const { certificateIds, hasUnsaved } =
    plan.action === HostFileImportAction.Refresh
      ? { certificateIds: [], hasUnsaved: false }
      : await importCertificateChains(
          plan.chainsToImport,
          {
            hostIdentifier: host.hostIdentifier,
            hostname: host.hostname,
            filePath: file.realPath,
            format: file.format
          },
          ctx,
          deps
        );
  const installationId = await upsertInstallationWithLinks(
    {
      fingerprint,
      locationType: plan.locationType,
      locationDetails: buildHostLocationDetails(host, file),
      name: buildHostInstallationName(host.hostIdentifier, host.hostname, file.realPath),
      keystoreStatus: plan.keystoreStatus,
      certificateIds,
      refreshOnly: plan.action === HostFileImportAction.Refresh
    },
    ctx,
    deps
  );

  return { installationId, certificateIds, hasUnsaved };
};

export const buildScanRequest = (
  targetConfig: TLinuxServerTargetConfig,
  keystorePasswords: TKeystorePassword[],
  filePaths: string[] = []
): TCertificateScanRequest => ({
  searchFolderPaths: targetConfig.searchFolderPaths,
  skipFolderPaths: targetConfig.skipFolderPaths,
  maxFolderDepth: targetConfig.maxFolderDepth,
  maxFileSizeBytes: targetConfig.maxFileSizeKb * BYTES_PER_KB,
  filePaths,
  keystorePasswords
});

export type THostScanRun<TConfig> = {
  discoveryId: string;
  discoveryName: string;
  projectId: string;
  orgId: string;
  targetConfig: TConfig;
  ctx: TWriteContext;
  writeLimit: ReturnType<typeof pLimit>;
  certificateIds: Set<string>;
  installationIds: Set<string>;
  removedInstallationIds: Set<string>;
};

// An issue in one place (a region) of one target (a connection). The scan message lists each reason once, with every
// place and target it happened in, so a reason repeated across many regions and connections stays one sentence.
export type THostScanPlacedIssue = { target: string; subject: string; place: string; reason: string };

// scannedTargets lists the targets the connection stands for, for scan types whose history shows what each run covered. A
// connection without them is one target, and says itself when it was read or saved only in part: something was denied,
// failed or was cut off by a limit, so a later scan could add more. A certificate that no scan can add doesn't count.
export type THostScanOutcome = {
  issues: string[];
  placedIssues?: THostScanPlacedIssue[];
  failure?: { label: string; message: string };
  isReadInPart?: boolean;
  scannedTargets?: TPkiDiscoveryScannedTarget[];
};

const MAX_LISTED_IN_ISSUE = 10;
const MAX_PLACE_GROUPS_IN_ISSUE = 5;

// One line per reason. Targets share a group only when the reason happened in exactly the same places for each of
// them, so a line never claims a place a target was fine in.
const mergePlacedIssues = (issues: THostScanPlacedIssue[]): string[] => {
  const byTargetReason = new Map<string, { target: string; subject: string; reason: string; places: string[] }>();
  issues.forEach(({ target, subject, reason, place }) => {
    const key = JSON.stringify([target, subject, reason]);
    const group = byTargetReason.get(key);
    if (!group) byTargetReason.set(key, { target, subject, reason, places: [place] });
    else if (!group.places.includes(place)) group.places.push(place);
  });

  type TPlaceGroup = { places: string[]; targets: string[] };
  const lines = new Map<string, { subject: string; reason: string; groups: Map<string, TPlaceGroup> }>();
  byTargetReason.forEach(({ target, subject, reason, places }) => {
    const lineKey = JSON.stringify([subject, reason]);
    const line = lines.get(lineKey) ?? { subject, reason, groups: new Map<string, TPlaceGroup>() };
    lines.set(lineKey, line);
    const groupKey = JSON.stringify(places);
    const group = line.groups.get(groupKey);
    if (!group) line.groups.set(groupKey, { places, targets: [target] });
    else if (!group.targets.includes(target)) group.targets.push(target);
  });

  return [...lines.values()].map(({ subject, reason, groups }) => {
    const all = [...groups.values()];
    const shown = all
      .slice(0, MAX_PLACE_GROUPS_IN_ISSUE)
      .map(
        ({ places, targets }) =>
          `in ${listItems(places, MAX_LISTED_IN_ISSUE)} (${listItems(targets, MAX_LISTED_IN_ISSUE)})`
      );
    const hiddenTargets = all
      .slice(MAX_PLACE_GROUPS_IN_ISSUE)
      .reduce((total, { targets }) => total + targets.length, 0);
    const more = hiddenTargets > 0 ? ` and for ${hiddenTargets} more connection${hiddenTargets === 1 ? "" : "s"}` : "";
    return `${subject} ${shown.join(" and ")}${more}: ${reason}`;
  });
};

export const buildHostScanMessage = (outcomes: THostScanOutcome[]): string | null => {
  const hostFailures = new Map<string, string[]>();
  outcomes.forEach(({ failure }) => {
    if (failure) hostFailures.set(failure.message, [...(hostFailures.get(failure.message) ?? []), failure.label]);
  });
  const failureIssues = [...hostFailures.entries()].map(
    ([message, labels]) => `${listItems(labels, MAX_LISTED_IN_ISSUE)}: ${message}`
  );
  const allIssues = [
    ...new Set([
      ...failureIssues,
      ...mergePlacedIssues(outcomes.flatMap(({ placedIssues }) => placedIssues ?? [])),
      ...outcomes.flatMap(({ issues }) => issues)
    ])
  ];
  return allIssues.length > 0 ? allIssues.join("; ") : null;
};

// Null when no connection listed its targets, so scan types that don't record them store nothing.
export const collectScannedTargets = (outcomes: THostScanOutcome[]): TPkiDiscoveryScannedTarget[] | null =>
  outcomes.some(({ scannedTargets }) => scannedTargets)
    ? outcomes.flatMap(({ scannedTargets }) => scannedTargets ?? [])
    : null;

// An ignored target was read, but nothing from it was saved, so a later scan can still add its certificates.
const NOT_FULLY_SCANNED: PkiDiscoveryScannedTargetStatus[] = [
  PkiDiscoveryScannedTargetStatus.Failed,
  PkiDiscoveryScannedTargetStatus.Partial,
  PkiDiscoveryScannedTargetStatus.Ignored
];

export const countTargets = (outcomes: THostScanOutcome[]) => ({
  targetsScannedCount: outcomes.reduce((total, { scannedTargets }) => total + (scannedTargets?.length ?? 1), 0),
  targetsFailedCount: outcomes.reduce((total, { scannedTargets, failure, isReadInPart }) => {
    if (!scannedTargets) return total + (failure || isReadInPart ? 1 : 0);
    return total + scannedTargets.filter(({ status }) => NOT_FULLY_SCANNED.includes(status)).length;
  }, 0)
});

type THostScanTargetConfig = { connectionIds: string[]; importStandaloneCaCertificates?: boolean };

export type THostScanDefinition<TConfig extends THostScanTargetConfig = THostScanTargetConfig> = THostScanType & {
  schema: z.ZodTypeAny;
  hostConcurrency?: number;
  // How many run.writeLimit writes may run at once (1 when left out). Two writes to the same installation rows can undo
  // each other's link replacement (replaceCertificateLinks, deleteLinksNotIn) and removals, so raise it only for a type
  // whose concurrent writes touch disjoint rows. ACM can: each account and region writes its own rows, and its claim
  // (claimAcmPair) keeps writes of one pair in sequence.
  writeConcurrency?: number;
  // An edit that lets a scan read more through the connections the job already has, so Connect is checked again.
  // `edit` opens the refusal shown when the editor can't use one of them ("Adding a region").
  widening?: { edit: string; widens: (previous: TConfig, next: TConfig) => boolean };
  scanConnection: (
    connection: TAppConnectionRow | undefined,
    label: string,
    run: THostScanRun<TConfig>,
    deps: THostScanDeps
  ) => Promise<THostScanOutcome>;
  // Runs once after every connection, for what only the whole run can decide, and returns the notes to add. Must not
  // throw: the connections' results are already saved.
  settleRun?: (run: THostScanRun<TConfig>, deps: THostScanDeps) => Promise<THostScanPlacedIssue[]>;
};

// Saves what a connection without scannedTargets holds, one item at a time, and builds its outcome. Everything left
// unsaved goes through here, so nothing can be left out of the outcome's notes or of isReadInPart.
export const trackConnectionSaves = (
  run: Pick<THostScanRun<unknown>, "installationIds" | "certificateIds">,
  { place, itemsAt, issues, isReadInPart }: { place: string; itemsAt: string; issues: string[]; isReadInPart: boolean }
) => {
  const unsavedItems: string[] = [];
  let isPartial = isReadInPart;
  const leaveOut = (issue: string) => {
    issues.push(`${place}${issue}`);
    isPartial = true;
  };
  return {
    // For what the scan read and didn't save, for a reason other than a failed save.
    leaveOut: (issue: string) => leaveOut(`: ${issue}`),
    // Returns whether the whole item was saved, or holds only certificates no scan can add.
    save: async (item: string, write: () => Promise<TSavedItem>, logContext: string) => {
      try {
        const { installationId, certificateIds, hasUnsaved } = await write();
        if (installationId) run.installationIds.add(installationId);
        certificateIds.forEach((id) => run.certificateIds.add(id));
        if (hasUnsaved) unsavedItems.push(item);
        return !hasUnsaved;
      } catch (error) {
        leaveOut(` (${item}): ${toHostScanErrorMessage(error, logContext)}`);
        return false;
      }
    },
    outcome: (): THostScanOutcome => {
      if (unsavedItems.length > 0) leaveOut(`: ${unsavedIssue(itemsAt, unsavedItems)}`);
      return { issues, isReadInPart: isPartial };
    }
  };
};

const scanLinuxConnection = async (
  connection: TAppConnectionRow | undefined,
  label: string,
  run: THostScanRun<TLinuxServerTargetConfig>,
  deps: THostScanDeps
): Promise<THostScanOutcome> => {
  let hostLabel = label;
  const issues: string[] = [];
  try {
    const host = await resolveHost(connection, run.orgId, deps);
    hostLabel = host.hostIdentifier;
    const keystorePasswords = await loadKeystorePasswords(run.projectId, host, deps);
    const response = await scanHost(host, buildScanRequest(run.targetConfig, keystorePasswords), deps);

    issues.push(...summarizeHostScanIssues(host.hostIdentifier, response));
    const saves = trackConnectionSaves(run, {
      place: host.hostIdentifier,
      itemsAt: "in these files",
      issues,
      isReadInPart: isHostReadInPart(response)
    });

    await run.writeLimit(async () => {
      for (const file of response.files) {
        // eslint-disable-next-line no-await-in-loop
        await saves.save(
          file.realPath,
          () => writeHostFile({ ...host, hostname: response.host.hostname }, file, run.ctx, deps),
          `Linux Server discovery file import failed [discoveryId=${run.discoveryId}] [host=${host.hostIdentifier}] [file=${file.realPath}]`
        );
      }
    });
    return saves.outcome();
  } catch (error) {
    const message = toHostScanErrorMessage(
      error,
      `Linux Server discovery host failed [discoveryId=${run.discoveryId}] [connection=${label}]`
    );
    return { issues, failure: { label: hostLabel, message } };
  }
};

// Throws when the scan can't finish. runDiscoveryScan calls it and records the failure.
export const executeHostScan = async <TConfig extends THostScanTargetConfig>(
  discoveryConfig: TPkiDiscoveryConfigs,
  definition: THostScanDefinition<TConfig>,
  deps: THostScanDeps,
  scanHistoryId: string
): Promise<void> => {
  const discoveryId = discoveryConfig.id;
  const startedAt = new Date();
  const project = await deps.projectDAL.findById(discoveryConfig.projectId, deps.pkiDiscoveryConfigDAL.primaryNode());
  // findById leaves out a project scheduled for deletion.
  if (!project) {
    throw new BadRequestError({
      message: "The scan did not run because this discovery job is scheduled for deletion."
    });
  }
  const targetConfig = discoveryConfig.targetConfig as TConfig;

  logger.info(
    `${definition.label} discovery scan starting [discoveryId=${discoveryId}] [projectId=${discoveryConfig.projectId}]`
  );

  const certificateKmsKeyId = await deps.kmsDataKeyService.getProjectCertificateKmsKeyId(discoveryConfig.projectId);
  const kmsEncryptor = await deps.kmsKeyService.encryptWithKmsKey({ kmsId: certificateKmsKeyId });

  await startScanRun(discoveryId, scanHistoryId, startedAt, deps);

  const hostLimit = pLimit(definition.hostConcurrency ?? HOST_CONCURRENCY);
  const run: THostScanRun<TConfig> = {
    discoveryId,
    discoveryName: discoveryConfig.name,
    projectId: discoveryConfig.projectId,
    orgId: project.orgId,
    targetConfig,
    ctx: {
      projectId: discoveryConfig.projectId,
      discoveryId,
      scanTime: startedAt,
      importStandaloneCaCertificates: targetConfig.importStandaloneCaCertificates ?? false,
      kmsEncryptor,
      importsByFingerprint: new Map(),
      importsByLeaf: new WeakMap()
    },
    writeLimit: pLimit(definition.writeConcurrency ?? 1),
    certificateIds: new Set(),
    installationIds: new Set(),
    removedInstallationIds: new Set()
  };

  const connectionsById = new Map(
    (await deps.connectionAccessService.findByIds(targetConfig.connectionIds)).map((connection) => [
      connection.id,
      connection
    ])
  );

  const outcomes = await Promise.all(
    targetConfig.connectionIds.map((connectionId) => {
      // Jobs saved before the schemas lower-cased connection IDs can hold upper-case ones; Postgres returns lower case.
      const connection = connectionsById.get(connectionId.toLowerCase());
      return hostLimit(() =>
        definition.scanConnection(connection, connection?.name ?? "Deleted connection", run, deps)
      );
    })
  );

  const placedIssues = (await definition.settleRun?.(run, deps)) ?? [];

  if (await discardScanRunIfDeleted(discoveryId, scanHistoryId, deps)) return;

  const completedAt = new Date();
  const failedHosts = outcomes.filter(({ failure }) => failure).length;
  const allHostsFailed = failedHosts > 0 && failedHosts === targetConfig.connectionIds.length;
  const finalStatus = allHostsFailed ? PkiDiscoveryScanStatus.Failed : PkiDiscoveryScanStatus.Completed;
  const errorMessage = buildHostScanMessage([...outcomes, { issues: [], placedIssues }]);

  await finishScanRun(
    {
      discoveryId,
      scanHistoryId,
      status: finalStatus,
      completedAt,
      ...countTargets(outcomes),
      certificatesFoundCount: run.certificateIds.size,
      installationsFoundCount: run.installationIds.size,
      installationsRemovedCount: run.removedInstallationIds.size,
      errorMessage,
      scannedTargets: collectScannedTargets(outcomes)
    },
    deps
  );

  await sendScanCompletedTelemetry(deps.telemetryService, {
    discoveryId,
    discoveryType: definition.discoveryType,
    projectId: run.projectId,
    orgId: run.orgId,
    status: finalStatus,
    certificatesFound: run.certificateIds.size,
    installationsFound: run.installationIds.size,
    durationMs: completedAt.getTime() - startedAt.getTime()
  });

  logger.info(
    `${definition.label} discovery scan finished [discoveryId=${discoveryId}] [status=${finalStatus}] [certificates=${run.certificateIds.size}] [installations=${run.installationIds.size}] [removed=${run.removedInstallationIds.size}]`
  );
};

export type TRemovedInstallation = { id: string; name?: string | null };

type TRemovalRun = Pick<THostScanRun<unknown>, "discoveryId" | "discoveryName" | "projectId">;

// The installation is already gone when this runs, so a failure to record it is logged rather than failing the scan.
export const recordRemovedInstallations = async (
  run: TRemovalRun,
  removed: TRemovedInstallation[],
  deps: Pick<THostScanDeps, "auditLogService">
) => {
  for (const installation of removed) {
    try {
      // eslint-disable-next-line no-await-in-loop
      await deps.auditLogService.createAuditLog({
        projectId: run.projectId,
        actor: { type: ActorType.PLATFORM, metadata: {} },
        event: {
          type: EventType.DELETE_PKI_INSTALLATION,
          metadata: {
            installationId: installation.id,
            name: installation.name ?? null,
            discoveryJobId: run.discoveryId,
            discoveryJobName: run.discoveryName
          }
        }
      });
    } catch (error) {
      logger.error(
        error,
        `Failed to record an installation the scan removed [discoveryId=${run.discoveryId}] [installationId=${installation.id}]`
      );
    }
  }
};

// Deletes the given installations that no scan saw after this one started, audits and counts each removal. Each batch
// commits on its own and is recorded as it commits, so a later batch failing still reports the earlier ones.
// removableInBatch runs in the batch's transaction, so it can re-read the job under a lock that makes an edit wait.
export const removeStaleInstallations = async (
  run: TRemovalRun & Pick<THostScanRun<unknown>, "removedInstallationIds">,
  idsToRemove: string[],
  {
    lastSeenBefore,
    removableInBatch
  }: { lastSeenBefore: Date; removableInBatch: (batchIds: string[], tx: Knex) => Promise<string[]> },
  deps: Pick<THostScanDeps, "pkiCertificateInstallationDAL" | "auditLogService">
): Promise<number> => {
  if (idsToRemove.length === 0) return 0;
  const removed = await deps.pkiCertificateInstallationDAL.deleteByIds(run.projectId, idsToRemove, {
    lastSeenBefore,
    removableInBatch,
    onBatchDeleted: async (batch) => {
      if (batch.length === 0) return;
      batch.forEach(({ id }) => run.removedInstallationIds.add(id));
      await recordRemovedInstallations(run, batch, deps);
    }
  });
  return removed.length;
};

export const LINUX_SERVER_SCAN: THostScanDefinition<TLinuxServerTargetConfig> = {
  ...LINUX_SERVER_SCAN_TYPE,
  schema: LinuxServerTargetConfigSchema,
  scanConnection: scanLinuxConnection
};
