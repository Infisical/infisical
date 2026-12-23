import { createMongoAbility, MongoQuery, subject as caslSubject } from "@casl/ability";
import pLimit from "p-limit";
import { z } from "zod";

import { ProjectType, TableName, TPkiDiscoveryConfigs } from "@app/db/schemas";
import type { TActorContext } from "@app/domains/lib/actor-context";
import { ReadFrom } from "@app/domains/lib/data-access";
import { PermissionDeniedError, TPermissionDenial } from "@app/domains/lib/errors";
import {
  TConnectionAccessService,
  AppConnectionProvider,
  APP_CONNECTION_NAME_MAP
} from "@app/domains/platform/app-connections/ce/module";
import { TGatewayAttachService, TGatewayReadService } from "@app/domains/platform/gateway/ce/module";
import { PlanFeature, TLicenseService } from "@app/domains/platform/license/ce/module";
import {
  OrgPermissionGatewayActions,
  OrgPermissionSubjects,
  TOrgPermissionService
} from "@app/domains/platform/organizations/ce/module";
import {
  ProjectPermissionPkiDiscoveryActions,
  ProjectPermissionSub,
  TProjectPermissionService
} from "@app/domains/platform/projects/ce/module";
import { conditionsMatcher } from "@app/lib/casl";
import { BadRequestError, ConflictError, DatabaseError, ForbiddenRequestError, NotFoundError } from "@app/lib/errors";
import { logger } from "@app/lib/logger";
import { ResourceLimit } from "@app/lib/resource-limits";
import { retryWithBackoff } from "@app/lib/retry";
import { assertCertManagerOrgResourceLimit } from "@app/services/cert-manager-instance/cert-manager-resource-limit-fns";

import { TAbandonedClaim, TPkiDiscoveryConfigDALFactory, TScanTimes } from "./pki-discovery-config-dal";
import { discoveryEditVersion, TDiscoveryEditableFields, validateTargetConfig } from "./pki-discovery-fns";
import { hostConnectionWithoutGatewayMessage } from "./pki-discovery-host-fns";
import { isGatewayScanType } from "./pki-discovery-host-scan-fns";
import {
  getHostScanDefinition,
  isHostDiscoveryType,
  THostDiscoveryType,
  THostTargetConfig
} from "./pki-discovery-host-types";
import { TPkiDiscoveryScanHistoryDALFactory } from "./pki-discovery-scan-history-dal";
import {
  isScanInFlight,
  scanStatesDigest,
  MANUAL_SCAN_WAIT_HOURS,
  manualScanWait,
  settleJobScan,
  settleScanRun,
  TScanState
} from "./pki-discovery-scan-run-fns";
import {
  formatTargetConfigIssue,
  NetworkTargetConfigSchema,
  selectsCaStoresWithoutImport
} from "./pki-discovery-schemas";
import {
  PkiDiscoveryScanStatus,
  PkiDiscoveryType,
  TCreatePkiDiscoveryDTO,
  TDeletePkiDiscoveryDTO,
  TGetLatestScanDTO,
  TGetPkiDiscoveryDTO,
  TGetPkiDiscoveryScanStateDTO,
  TGetScanHistoryDTO,
  TListPkiDiscoveriesDTO,
  TNetworkTargetConfig,
  TPkiDiscoveryTargetConfig,
  TTriggerPkiDiscoveryScanDTO,
  TUpdatePkiDiscoveryDTO,
  TWindowsServerTargetConfig
} from "./pki-discovery-types";

// The frontend resets its draft only on this refusal, so it is told apart from the race 409 by name.
const STALE_EDIT_ERROR_NAME = "StaleDiscoveryJobEdit";
const STALE_EDIT_MESSAGE =
  "This discovery job changed after you opened it. Your changes weren't saved. Review the latest version and save again.";
const RACED_EDIT_MESSAGE = "The discovery job changed while your edit was being saved. Reload the job and try again.";
const DISCOVERY_JOB_NOT_FOUND = "This discovery job no longer exists. It may have been deleted.";

// CASL lists every rule for the action and subject type, so a refusal of one connection would list the grant on
// another; keep only the rules that apply to the connection that was refused.
const rulesForRefusedObject = (denial: TPermissionDenial): TPermissionDenial => {
  if (!denial.subjectFields) return denial;
  const target = caslSubject(denial.subject, { ...denial.subjectFields });
  return {
    ...denial,
    matchedRules: denial.matchedRules.filter(
      ({ conditions }) =>
        !conditions ||
        createMongoAbility([{ action: denial.action, subject: denial.subject, conditions: conditions as MongoQuery }], {
          conditionsMatcher
        }).can(denial.action, target)
    )
  };
};

// A claim is saved just before its queue job is added, so a missing queue job says nothing about a younger claim.
const CLAIM_QUEUEING_MS = 60 * 1000;
const RELEASE_CLAIM_RETRIES = 3;
const RELEASE_CLAIM_RETRY_BASE_MS = 250;
const CONNECTION_VALIDATION_CONCURRENCY = 5;

// Jobs saved before the schemas lower-cased connection IDs can hold upper-case ones; Postgres returns uuids lower-case.
const hostConnectionIds = (discoveryType: string, targetConfig: unknown) =>
  isHostDiscoveryType(discoveryType)
    ? (targetConfig as THostTargetConfig).connectionIds.map((connectionId) => connectionId.toLowerCase())
    : [];

type TPkiDiscoveryServiceFactoryDep = {
  pkiDiscoveryConfigDAL: Pick<
    TPkiDiscoveryConfigDALFactory,
    | "create"
    | "findById"
    | "updateById"
    | "deleteById"
    | "findByProjectId"
    | "countByProjectId"
    | "findByIdWithInstallationCounts"
    | "claimScanSlot"
    | "releaseScanClaim"
    | "primaryNode"
    | "transaction"
    | "findByIdForUpdate"
    | "findInFlightScans"
    | "findScanStates"
    | "findScanTimes"
  >;
  pkiDiscoveryScanHistoryDAL: Pick<
    TPkiDiscoveryScanHistoryDALFactory,
    "findLatestByDiscoveryId" | "findByDiscoveryId" | "countByDiscoveryId"
  >;
  projectPermissionService: TProjectPermissionService;
  orgPermissionService: TOrgPermissionService;
  licenseService: TLicenseService;
  gatewayReadService: Pick<TGatewayReadService, "findGatewayById" | "findPoolById">;
  gatewayAttachService: Pick<
    TGatewayAttachService,
    "resolveAttachableGatewayFromPool" | "assertIndividualGatewayAllowed"
  >;
  connectionAccessService: Pick<TConnectionAccessService, "connectForProject" | "findByIds">;
  queuePkiDiscoveryScan: (discoveryId: string, claimedAt: Date) => Promise<void>;
  hasQueuedScan: (discoveryId: string, claimedAt: Date) => Promise<boolean>;
};

type TResponseJob = TDiscoveryEditableFields &
  TScanState &
  Pick<TPkiDiscoveryConfigs, "id" | "discoveryType" | "lastScanMessage">;

type TJobContext = {
  loadedConnectionIds: Set<string>;
  // Null when the caller can't read the job, whose connection names a response would otherwise show.
  connectionsById: Map<string, { id: string; name: string; app: AppConnectionProvider }> | null;
  inFlightIds: string[];
  scanTimes: Map<string, TScanTimes>;
  abandonedClaims: TAbandonedClaim[];
};

export type TPkiDiscoveryServiceFactory = ReturnType<typeof pkiDiscoveryServiceFactory>;

export const pkiDiscoveryServiceFactory = ({
  pkiDiscoveryConfigDAL,
  pkiDiscoveryScanHistoryDAL,
  projectPermissionService,
  orgPermissionService,
  licenseService,
  gatewayReadService,
  gatewayAttachService,
  connectionAccessService,
  queuePkiDiscoveryScan,
  hasQueuedScan
}: TPkiDiscoveryServiceFactoryDep) => {
  // Whether no queue job is left to run a job's Pending claim: a process died between the claim and the queue add, or a run
  // couldn't record its failure. Any doubt answers no. The claim's age is counted from updatedAt too, because the previous
  // release claims without writing lastScanQueuedAt; a claim that never had one isn't told apart, so it is never abandoned.
  const $findAbandonedClaim = async (job: TScanState & { id: string }): Promise<TAbandonedClaim | null> => {
    const claimedAt = job.lastScanQueuedAt;
    if (job.lastScanStatus !== PkiDiscoveryScanStatus.Pending || !claimedAt) return null;
    const unchangedSince = new Date(Date.now() - CLAIM_QUEUEING_MS);
    if (claimedAt > unchangedSince || job.updatedAt > unchangedSince) return null;
    try {
      return (await hasQueuedScan(job.id, claimedAt)) ? null : { discoveryId: job.id, claimedAt, unchangedSince };
    } catch (error) {
      logger.error(error, `Failed to look up a queued PKI discovery scan [discoveryId=${job.id}]`);
      return null;
    }
  };

  // The one answer to which scans of a project are in flight, for scan-state, the job responses and Run scan. The queue is
  // read only for a claim old enough to be abandoned, so polling stays cheap.
  const $splitAbandonedClaims = async <T extends TScanState & { id: string }>(scans: T[]) => {
    const claims = await Promise.all(scans.map($findAbandonedClaim));
    return {
      inFlight: scans.filter((_scan, index) => !claims[index]),
      abandonedClaims: claims.filter((claim) => claim !== null)
    };
  };

  const $findScansInFlight = async (projectId: string) =>
    $splitAbandonedClaims(
      await pkiDiscoveryConfigDAL.findInFlightScans(projectId, pkiDiscoveryConfigDAL.primaryNode())
    );

  // Everything a job response needs besides the row. A write loads it before it saves, so a read that fails refuses the
  // request instead of reporting a saved one as failed. The job screens stop refetching once the flags clear and send
  // editVersion back on save, so everything they show is read from the primary: a replica that is behind would leave old
  // rows on screen.
  const $loadJobContext = async ({
    jobs,
    connectionIds,
    projectId,
    orgId,
    canReadJob
  }: {
    jobs: (TScanState & { id: string })[];
    connectionIds: string[];
    projectId: string;
    orgId: string;
    canReadJob: boolean;
  }): Promise<TJobContext> => {
    const primary = pkiDiscoveryConfigDAL.primaryNode();
    const loadedConnectionIds = new Set(connectionIds);
    const rows = canReadJob
      ? await connectionAccessService.findByIds([...loadedConnectionIds], { orgId }, { readFrom: ReadFrom.Primary })
      : null;
    const { inFlight, abandonedClaims } = await $findScansInFlight(projectId);
    const scanTimes = await pkiDiscoveryConfigDAL.findScanTimes(
      jobs.map(({ id }) => id),
      primary
    );
    return {
      loadedConnectionIds,
      connectionsById:
        rows &&
        new Map(rows.map((row) => [row.id, { id: row.id, name: row.name, app: row.app as AppConnectionProvider }])),
      inFlightIds: inFlight.map(({ id }) => id),
      scanTimes,
      abandonedClaims
    };
  };

  // Every job response is built here, so a save returns what the next get or list would. Synchronous, so nothing can fail
  // between a save and its response.
  const $toJobResponse = <T extends TResponseJob>(discovery: T, context: TJobContext) => {
    const { connectionsById } = context;
    const { lastCompletedAt = null, lastFullScanAt = null } = context.scanTimes.get(discovery.id) ?? {};
    const isAbandoned = context.abandonedClaims.some(
      ({ discoveryId, claimedAt }) =>
        discoveryId === discovery.id &&
        discovery.lastScanStatus === PkiDiscoveryScanStatus.Pending &&
        discovery.lastScanQueuedAt?.getTime() === claimedAt.getTime()
    );
    const scanInFlight = isScanInFlight(discovery) && !isAbandoned;
    return {
      ...settleJobScan(discovery, scanInFlight),
      lastScannedAt: lastCompletedAt,
      ...(connectionsById && {
        connections: hostConnectionIds(discovery.discoveryType, discovery.targetConfig).flatMap(
          (id) => connectionsById.get(id) ?? []
        )
      }),
      editVersion: discoveryEditVersion(discovery),
      scanInFlight,
      otherScanInFlight: context.inFlightIds.some((id) => id !== discovery.id),
      manualScanAvailableInSeconds: manualScanWait(lastFullScanAt)?.availableInSeconds ?? null
    };
  };

  const $toReadResponses = async <T extends TResponseJob>(discoveries: T[], projectId: string, orgId: string) => {
    if (!discoveries.length) return [];
    const context = await $loadJobContext({
      jobs: discoveries,
      connectionIds: discoveries.flatMap(({ discoveryType, targetConfig }) =>
        hostConnectionIds(discoveryType, targetConfig)
      ),
      projectId,
      orgId,
      canReadJob: true
    });
    return discoveries.map((discovery) => $toJobResponse(discovery, context));
  };

  const $parseTargetConfig = <T>(schema: z.ZodTypeAny, targetConfig: TPkiDiscoveryTargetConfig): T => {
    const parsed = schema.safeParse(targetConfig);
    if (!parsed.success) {
      throw new BadRequestError({ message: parsed.error.issues.slice(0, 3).map(formatTargetConfigIssue).join("; ") });
    }
    return parsed.data as T;
  };

  const $validateNetworkTarget = (targetConfig: TPkiDiscoveryTargetConfig, hasGateway: boolean) => {
    const config = $parseTargetConfig<TNetworkTargetConfig>(NetworkTargetConfigSchema, targetConfig);
    const validation = validateTargetConfig(config.ipRanges, config.ports, config.domains, hasGateway);
    if (!validation.valid) {
      throw new BadRequestError({ message: validation.error || "Invalid target configuration" });
    }
    return config;
  };

  const $validateHostTarget = async (
    discoveryType: THostDiscoveryType,
    targetConfig: TPkiDiscoveryTargetConfig,
    projectId: string,
    actor: TActorContext,
    canReadJob: boolean,
    existingConnectionIds?: string[],
    widenedConnectionIds?: string[]
  ): Promise<THostTargetConfig> => {
    const hostType = getHostScanDefinition(discoveryType);
    const config = $parseTargetConfig<THostTargetConfig>(hostType.schema, targetConfig);
    const alreadyValidated = new Set(existingConnectionIds);
    const widened = new Set(widenedConnectionIds);
    const newConnectionIds = config.connectionIds.filter((connectionId) => !alreadyValidated.has(connectionId));
    const limit = pLimit(CONNECTION_VALIDATION_CONCURRENCY);
    const connect = async (connectionId: string) => {
      try {
        return await connectionAccessService.connectForProject(hostType.app, { connectionId, projectId }, actor);
      } catch (error) {
        // A connection in a project the editor isn't a member of is refused before any permission check, so it
        // carries no denial.
        const isConnectRefusal =
          error instanceof PermissionDeniedError &&
          !error.isBoundaryRefusal &&
          (error.denial !== undefined || error.name === "ProjectMembershipNotFound");
        if (!isConnectRefusal) throw error;
        const connectionKind = APP_CONNECTION_NAME_MAP[hostType.app];
        let refused = `with ID ${connectionId}`;
        let reason = "";
        if (hostType.widening && widened.has(connectionId)) {
          reason = `${hostType.widening.edit} needs permission to use every connection on the job. `;
          // The job already shows the names of its own connections to everyone who can read it, so only those are named.
          const [connection] = canReadJob ? await connectionAccessService.findByIds([connectionId]) : [];
          if (connection) refused = `'${connection.name}'`;
        }
        const message = `${reason}You can't use the ${connectionKind} connection ${refused}.`;
        throw error.denial
          ? new PermissionDeniedError({ denial: rulesForRefusedObject(error.denial), cause: error, message })
          : new PermissionDeniedError({ name: "PermissionDenied", cause: error, message });
      }
    };
    const connections = await Promise.all(newConnectionIds.map((connectionId) => limit(() => connect(connectionId))));
    if (
      discoveryType === PkiDiscoveryType.WindowsServer &&
      selectsCaStoresWithoutImport(config as TWindowsServerTargetConfig)
    ) {
      throw new BadRequestError({
        message:
          "The Intermediate and Trusted Root stores only hold CA certificates. Turn on importStandaloneCaCertificates or remove them from certificateStores."
      });
    }
    if (isGatewayScanType(hostType)) {
      const connectionWithoutGateway = connections.find(
        (connection) => !connection.gatewayId && !connection.gatewayPoolId
      );
      if (connectionWithoutGateway) {
        throw new BadRequestError({
          message: hostConnectionWithoutGatewayMessage(hostType, connectionWithoutGateway.name)
        });
      }
    }
    return config;
  };

  const $assertJobGatewayAllowed = (discoveryType: PkiDiscoveryType, hasJobGateway: boolean) => {
    if (isHostDiscoveryType(discoveryType) && hasJobGateway) {
      const hostType = getHostScanDefinition(discoveryType);
      const connectionKind = APP_CONNECTION_NAME_MAP[hostType.app];
      throw new BadRequestError({
        message: isGatewayScanType(hostType)
          ? `${hostType.label} discovery uses the gateway of each ${connectionKind} connection, so a gateway or gateway pool cannot be set on the job`
          : `${hostType.label} discovery calls ${connectionKind} directly, so a gateway or gateway pool cannot be set on the job`
      });
    }
  };

  const $validateTarget = async ({
    discoveryType,
    targetConfig,
    hasGateway,
    projectId,
    actor,
    canReadJob,
    existingConnectionIds,
    widenedConnectionIds
  }: {
    discoveryType: PkiDiscoveryType;
    targetConfig: TPkiDiscoveryTargetConfig;
    hasGateway: boolean;
    projectId: string;
    actor: TActorContext;
    canReadJob: boolean;
    existingConnectionIds?: string[];
    // Connections the job already has that an edit widening the target re-checks, so a refusal can say why.
    widenedConnectionIds?: string[];
  }): Promise<TPkiDiscoveryTargetConfig> => {
    switch (discoveryType) {
      case PkiDiscoveryType.Network:
        return $validateNetworkTarget(targetConfig, hasGateway);
      case PkiDiscoveryType.LinuxServer:
      case PkiDiscoveryType.WindowsServer:
      case PkiDiscoveryType.Kubernetes:
      case PkiDiscoveryType.AwsAcm:
        return $validateHostTarget(
          discoveryType,
          targetConfig,
          projectId,
          actor,
          canReadJob,
          existingConnectionIds,
          widenedConnectionIds
        );
      default:
        throw new BadRequestError({ message: `Unsupported discovery type: ${discoveryType as string}` });
    }
  };

  const createDiscovery = async ({
    projectId,
    name,
    description,
    discoveryType = PkiDiscoveryType.Network,
    targetConfig,
    isAutoScanEnabled,
    scanIntervalDays,
    gatewayId,
    gatewayPoolId,
    actor
  }: TCreatePkiDiscoveryDTO) => {
    if (gatewayId && gatewayPoolId) {
      throw new BadRequestError({ message: "Cannot specify both a gateway and a gateway pool" });
    }

    const permission = await projectPermissionService.getProjectPermission({
      actor,
      projectId,
      type: ProjectType.CertificateManager
    });

    permission.assert({
      action: ProjectPermissionPkiDiscoveryActions.Create,
      subject: ProjectPermissionSub.PkiDiscovery
    });
    const canReadJob = permission.can({
      action: ProjectPermissionPkiDiscoveryActions.Read,
      subject: ProjectPermissionSub.PkiDiscovery
    });

    // Creation only; existing discoveries keep scanning and stay editable.
    const plan = await licenseService.getPlan(actor.org.id);
    if (!plan.has(PlanFeature.PkiDiscovery)) {
      throw new BadRequestError({
        message:
          "Failed to create certificate discovery due to plan restriction. Upgrade plan to use certificate discovery."
      });
    }

    await assertCertManagerOrgResourceLimit({
      licenseService,
      dal: pkiDiscoveryConfigDAL,
      orgId: actor.org.id,
      limit: ResourceLimit.PkiDiscoveryJobsPerOrg,
      table: TableName.PkiDiscoveryConfig,
      describe: (max) =>
        `Your organization already has the maximum of ${max} certificate discovery jobs. Delete discovery jobs you no longer use before creating another.`
    });

    $assertJobGatewayAllowed(discoveryType, Boolean(gatewayId || gatewayPoolId));
    const validatedTargetConfig = await $validateTarget({
      discoveryType,
      targetConfig,
      hasGateway: Boolean(gatewayId || gatewayPoolId),
      projectId,
      actor,
      canReadJob
    });

    if (gatewayId) {
      const gateway = await gatewayReadService.findGatewayById({ gatewayId, orgId: actor.org.id });
      if (!gateway) {
        throw new BadRequestError({ message: "Gateway not found or does not belong to this organization" });
      }

      const orgPermission = await orgPermissionService.getOrgPermission({ actor });

      orgPermission.assert({
        action: OrgPermissionGatewayActions.AttachGateways,
        subject: OrgPermissionSubjects.Gateway
      });

      await gatewayAttachService.assertIndividualGatewayAllowed({ orgId: actor.org.id, gatewayId });
    } else if (gatewayPoolId) {
      await gatewayAttachService.resolveAttachableGatewayFromPool({
        poolId: gatewayPoolId,
        orgId: actor.org.id,
        actor
      });
    }

    const context = await $loadJobContext({
      jobs: [],
      connectionIds: hostConnectionIds(discoveryType, validatedTargetConfig),
      projectId,
      orgId: actor.org.id,
      canReadJob
    });

    try {
      const discovery = await pkiDiscoveryConfigDAL.create({
        projectId,
        name,
        description,
        discoveryType,
        targetConfig: validatedTargetConfig,
        isAutoScanEnabled: isAutoScanEnabled ?? false,
        scanIntervalDays: isAutoScanEnabled ? scanIntervalDays : null,
        gatewayId: gatewayPoolId ? null : gatewayId,
        gatewayPoolId: gatewayPoolId ?? null,
        isActive: true
      });
      return $toJobResponse(discovery, context);
    } catch (error) {
      const dbError = error instanceof DatabaseError ? (error.error as { code?: string }) : null;
      if (dbError?.code === "23505") {
        throw new BadRequestError({
          message: `A discovery job named '${name}' already exists. Choose another name.`
        });
      }
      throw error;
    }
  };

  const updateDiscovery = async ({
    discoveryId,
    name,
    description,
    targetConfig,
    isAutoScanEnabled,
    scanIntervalDays,
    gatewayId,
    gatewayPoolId,
    isActive,
    expectedEditVersion,
    actor
  }: TUpdatePkiDiscoveryDTO) => {
    if (gatewayId && gatewayPoolId) {
      throw new BadRequestError({ message: "Cannot specify both a gateway and a gateway pool" });
    }

    const discovery = await pkiDiscoveryConfigDAL.findById(discoveryId, pkiDiscoveryConfigDAL.primaryNode());
    if (!discovery) {
      throw new NotFoundError({ message: DISCOVERY_JOB_NOT_FOUND });
    }

    const permission = await projectPermissionService.getProjectPermission({
      actor,
      projectId: discovery.projectId,
      type: ProjectType.CertificateManager
    });

    permission.assert({
      action: ProjectPermissionPkiDiscoveryActions.Edit,
      subject: ProjectPermissionSub.PkiDiscovery
    });
    const canReadJob = permission.can({
      action: ProjectPermissionPkiDiscoveryActions.Read,
      subject: ProjectPermissionSub.PkiDiscovery
    });

    // Before the checks below, which judge the draft against the saved job: a draft of an older version would fail them
    // with an error that doesn't say the job changed. Checked again under the lock for a save that races this one.
    const assertDraftIsCurrent = (saved: TDiscoveryEditableFields) => {
      if (expectedEditVersion !== undefined && discoveryEditVersion(saved) !== expectedEditVersion) {
        throw new ConflictError({ name: STALE_EDIT_ERROR_NAME, message: STALE_EDIT_MESSAGE });
      }
    };
    assertDraftIsCurrent(discovery);

    const discoveryType = (discovery.discoveryType as PkiDiscoveryType) || PkiDiscoveryType.Network;
    const gatewayIdValue = gatewayPoolId ? null : gatewayId;
    const gatewayPoolIdValue = gatewayId ? null : gatewayPoolId;
    const isGatewayChanging = gatewayIdValue !== undefined || gatewayPoolIdValue !== undefined;
    const effectiveHasGateway = Boolean(
      (gatewayIdValue === undefined ? discovery.gatewayId : gatewayIdValue) ||
      (gatewayPoolIdValue === undefined ? discovery.gatewayPoolId : gatewayPoolIdValue)
    );

    $assertJobGatewayAllowed(discoveryType, Boolean(gatewayId || gatewayPoolId));

    // A connection the job already uses skips the Connect check, unless the edit lets the scan read more through it
    // (more namespaces of a cluster, more regions of an account): then every connection of the job is checked again.
    const widensSavedTarget = (savedTargetConfig: unknown): boolean => {
      if (!targetConfig || !isHostDiscoveryType(discoveryType)) return false;
      const hostType = getHostScanDefinition(discoveryType);
      return Boolean(
        hostType.widening?.widens(
          savedTargetConfig as THostTargetConfig,
          $parseTargetConfig<THostTargetConfig>(hostType.schema, targetConfig)
        )
      );
    };
    const connectionsSkippingConnectCheck = (savedTargetConfig: unknown): string[] =>
      targetConfig && !widensSavedTarget(savedTargetConfig) ? hostConnectionIds(discoveryType, savedTargetConfig) : [];
    const existingConnectionIds = isHostDiscoveryType(discoveryType)
      ? connectionsSkippingConnectCheck(discovery.targetConfig)
      : undefined;
    const widenedConnectionIds = widensSavedTarget(discovery.targetConfig)
      ? hostConnectionIds(discoveryType, discovery.targetConfig)
      : undefined;

    const validatedTargetConfig = targetConfig
      ? await $validateTarget({
          discoveryType,
          targetConfig,
          hasGateway: effectiveHasGateway,
          projectId: discovery.projectId,
          actor,
          canReadJob,
          existingConnectionIds,
          widenedConnectionIds
        })
      : undefined;

    if (!targetConfig && isGatewayChanging && discoveryType === PkiDiscoveryType.Network) {
      $validateNetworkTarget(discovery.targetConfig as TPkiDiscoveryTargetConfig, effectiveHasGateway);
    }

    if (gatewayId) {
      const gateway = await gatewayReadService.findGatewayById({ gatewayId, orgId: actor.org.id });
      if (!gateway) {
        throw new BadRequestError({ message: "Gateway not found or does not belong to this organization" });
      }

      const orgPermission = await orgPermissionService.getOrgPermission({ actor });

      orgPermission.assert({
        action: OrgPermissionGatewayActions.AttachGateways,
        subject: OrgPermissionSubjects.Gateway
      });

      await gatewayAttachService.assertIndividualGatewayAllowed({
        orgId: actor.org.id,
        gatewayId,
        previousGatewayId: discovery.gatewayId
      });
    } else if (gatewayPoolId && gatewayPoolId !== discovery.gatewayPoolId) {
      await gatewayAttachService.resolveAttachableGatewayFromPool({
        poolId: gatewayPoolId,
        orgId: actor.org.id,
        actor
      });
    }

    const context = await $loadJobContext({
      jobs: [discovery],
      connectionIds: hostConnectionIds(discoveryType, validatedTargetConfig ?? discovery.targetConfig),
      projectId: discovery.projectId,
      orgId: actor.org.id,
      canReadJob
    });

    try {
      // The Connect checks above call KMS, so they run before the transaction against an unlocked read. Under the lock,
      // the saved job decides which connections needed one, and an edit that raced another is refused rather than
      // saved with a connection left unchecked.
      const updatedDiscovery = await pkiDiscoveryConfigDAL.transaction(async (tx) => {
        const locked = await pkiDiscoveryConfigDAL.findByIdForUpdate(discoveryId, tx);
        if (!locked) {
          throw new NotFoundError({ message: DISCOVERY_JOB_NOT_FOUND });
        }
        assertDraftIsCurrent(locked);
        if (validatedTargetConfig && existingConnectionIds) {
          const skippedEarlier = new Set(existingConnectionIds);
          const skippable = new Set(connectionsSkippingConnectCheck(locked.targetConfig));
          const unchecked = hostConnectionIds(discoveryType, validatedTargetConfig).some(
            (connectionId) => skippedEarlier.has(connectionId) && !skippable.has(connectionId)
          );
          if (unchecked) throw new ConflictError({ message: RACED_EDIT_MESSAGE });
        }
        // An edit without a target keeps the locked job's, whose connections another save can have changed since the
        // response's were loaded.
        const isResponseLoaded = hostConnectionIds(discoveryType, validatedTargetConfig ?? locked.targetConfig).every(
          (connectionId) => context.loadedConnectionIds.has(connectionId)
        );
        if (!isResponseLoaded) throw new ConflictError({ message: RACED_EDIT_MESSAGE });
        return pkiDiscoveryConfigDAL.updateById(
          discoveryId,
          {
            name,
            description,
            targetConfig: validatedTargetConfig,
            isAutoScanEnabled,
            scanIntervalDays: isAutoScanEnabled ? scanIntervalDays : null,
            gatewayId: gatewayIdValue,
            gatewayPoolId: gatewayPoolIdValue,
            isActive
          },
          tx
        );
      });
      return $toJobResponse(updatedDiscovery, context);
    } catch (error) {
      const dbError = error instanceof DatabaseError ? (error.error as { code?: string }) : null;
      if (dbError?.code === "23505") {
        throw new BadRequestError({
          message: `A discovery job named '${name}' already exists. Choose another name.`
        });
      }
      throw error;
    }
  };

  const deleteDiscovery = async ({ discoveryId, actor }: TDeletePkiDiscoveryDTO) => {
    const discovery = await pkiDiscoveryConfigDAL.findById(discoveryId, pkiDiscoveryConfigDAL.primaryNode());
    if (!discovery) {
      throw new NotFoundError({ message: DISCOVERY_JOB_NOT_FOUND });
    }

    const permission = await projectPermissionService.getProjectPermission({
      actor,
      projectId: discovery.projectId,
      type: ProjectType.CertificateManager
    });

    permission.assert({
      action: ProjectPermissionPkiDiscoveryActions.Delete,
      subject: ProjectPermissionSub.PkiDiscovery
    });

    const context = await $loadJobContext({
      jobs: [discovery],
      connectionIds: [],
      projectId: discovery.projectId,
      orgId: actor.org.id,
      canReadJob: false
    });

    await pkiDiscoveryConfigDAL.deleteById(discoveryId);

    return $toJobResponse(discovery, context);
  };

  const getDiscovery = async ({ discoveryId, actor }: TGetPkiDiscoveryDTO) => {
    const discovery = await pkiDiscoveryConfigDAL.findByIdWithInstallationCounts(
      discoveryId,
      pkiDiscoveryConfigDAL.primaryNode()
    );
    if (!discovery) {
      throw new NotFoundError({ message: DISCOVERY_JOB_NOT_FOUND });
    }

    const permission = await projectPermissionService.getProjectPermission({
      actor,
      projectId: discovery.projectId,
      type: ProjectType.CertificateManager
    });

    permission.assert({
      action: ProjectPermissionPkiDiscoveryActions.Read,
      subject: ProjectPermissionSub.PkiDiscovery
    });

    let gatewayName: string | null = null;
    let gatewayPoolName: string | null = null;
    if (discovery.gatewayId) {
      const gateway = await gatewayReadService.findGatewayById(
        { gatewayId: discovery.gatewayId },
        { readFrom: ReadFrom.Primary }
      );
      if (gateway) {
        gatewayName = gateway.name;
      }
    } else if (discovery.gatewayPoolId) {
      const pool = await gatewayReadService.findPoolById(
        { poolId: discovery.gatewayPoolId },
        { readFrom: ReadFrom.Primary }
      );
      if (pool) {
        gatewayPoolName = pool.name;
      }
    }

    const [response] = await $toReadResponses([discovery], discovery.projectId, actor.org.id);

    return { ...response, gatewayName, gatewayPoolName };
  };

  const listDiscoveries = async ({ projectId, offset, limit, search, actor }: TListPkiDiscoveriesDTO) => {
    const permission = await projectPermissionService.getProjectPermission({
      actor,
      projectId,
      type: ProjectType.CertificateManager
    });

    permission.assert({
      action: ProjectPermissionPkiDiscoveryActions.Read,
      subject: ProjectPermissionSub.PkiDiscovery
    });

    const tx = pkiDiscoveryConfigDAL.primaryNode();
    const discoveries = await pkiDiscoveryConfigDAL.findByProjectId(projectId, { offset, limit, search, tx });
    const totalCount = await pkiDiscoveryConfigDAL.countByProjectId(projectId, { search, tx });

    return { discoveries: await $toReadResponses(discoveries, projectId, actor.org.id), totalCount };
  };

  const getScanState = async ({ projectId, actor }: TGetPkiDiscoveryScanStateDTO) => {
    const permission = await projectPermissionService.getProjectPermission({
      actor,
      projectId,
      type: ProjectType.CertificateManager
    });

    permission.assert({
      action: ProjectPermissionPkiDiscoveryActions.Read,
      subject: ProjectPermissionSub.PkiDiscovery
    });

    const scans = await pkiDiscoveryConfigDAL.findScanStates(projectId, pkiDiscoveryConfigDAL.primaryNode());
    const { inFlight } = await $splitAbandonedClaims(scans.filter(isScanInFlight));
    const running = inFlight.filter(({ lastScanStatus }) => lastScanStatus === PkiDiscoveryScanStatus.Running);
    return {
      inFlightDiscoveryIds: inFlight.map(({ id }) => id),
      runningDiscoveryIds: running.map(({ id }) => id),
      lastFinishedScan: scans.length > 0 ? scanStatesDigest(scans) : null
    };
  };

  const triggerScan = async ({ discoveryId, actor }: TTriggerPkiDiscoveryScanDTO) => {
    const discovery = await pkiDiscoveryConfigDAL.findById(discoveryId, pkiDiscoveryConfigDAL.primaryNode());
    if (!discovery) {
      throw new NotFoundError({ message: DISCOVERY_JOB_NOT_FOUND });
    }

    const permission = await projectPermissionService.getProjectPermission({
      actor,
      projectId: discovery.projectId,
      type: ProjectType.CertificateManager
    });

    permission.assert({
      action: ProjectPermissionPkiDiscoveryActions.RunScan,
      subject: ProjectPermissionSub.PkiDiscovery
    });

    if (!discovery.isActive) {
      throw new BadRequestError({ message: "This discovery job is paused, so it can't run a scan." });
    }

    const scanTimes = await pkiDiscoveryConfigDAL.findScanTimes([discoveryId], pkiDiscoveryConfigDAL.primaryNode());
    const wait = manualScanWait(scanTimes.get(discoveryId)?.lastFullScanAt ?? null);
    if (wait) {
      const availableAtMinute = new Date(Math.ceil(wait.availableAt.getTime() / 60_000) * 60_000);
      throw new ForbiddenRequestError({
        message: `This job completed a scan less than ${MANUAL_SCAN_WAIT_HOURS} hours ago. You can run a manual scan again after ${availableAtMinute.toISOString().slice(0, 16).replace("T", " ")} UTC.`
      });
    }

    const findScansInFlightUnlessOwn = async () => {
      const scans = await $findScansInFlight(discovery.projectId);
      if (scans.inFlight.some(({ id }) => id === discoveryId)) {
        throw new BadRequestError({ message: "A scan is already in progress for this discovery job." });
      }
      return scans;
    };
    const { abandonedClaims } = await findScansInFlightUnlessOwn();

    const claimedAt = await pkiDiscoveryConfigDAL.claimScanSlot(discoveryId, discovery.projectId, { abandonedClaims });
    if (!claimedAt) {
      await findScansInFlightUnlessOwn();
      throw new BadRequestError({
        message: "Another discovery job is running or waiting to start a scan. Wait for it to finish, then try again."
      });
    }

    try {
      await queuePkiDiscoveryScan(discoveryId, claimedAt);
    } catch (error) {
      await retryWithBackoff(
        () => pkiDiscoveryConfigDAL.releaseScanClaim(discoveryId, claimedAt, discovery),
        RELEASE_CLAIM_RETRIES,
        RELEASE_CLAIM_RETRY_BASE_MS
      ).catch((releaseError: unknown) =>
        logger.error(releaseError, `Failed to release a PKI discovery scan claim [discoveryId=${discoveryId}]`)
      );
      throw error;
    }

    return { message: "Scan queued successfully", name: discovery.name, projectId: discovery.projectId };
  };

  const getLatestScan = async ({ discoveryId, actor }: TGetLatestScanDTO) => {
    const discovery = await pkiDiscoveryConfigDAL.findById(discoveryId, pkiDiscoveryConfigDAL.primaryNode());
    if (!discovery) {
      throw new NotFoundError({ message: DISCOVERY_JOB_NOT_FOUND });
    }

    const permission = await projectPermissionService.getProjectPermission({
      actor,
      projectId: discovery.projectId,
      type: ProjectType.CertificateManager
    });

    permission.assert({
      action: ProjectPermissionPkiDiscoveryActions.Read,
      subject: ProjectPermissionSub.PkiDiscovery
    });

    const latestScan = await pkiDiscoveryScanHistoryDAL.findLatestByDiscoveryId(
      discoveryId,
      pkiDiscoveryConfigDAL.primaryNode()
    );

    return latestScan ? settleScanRun(latestScan, discovery) : null;
  };

  const getScanHistory = async ({ discoveryId, offset, limit, actor }: TGetScanHistoryDTO) => {
    const tx = pkiDiscoveryConfigDAL.primaryNode();
    const discovery = await pkiDiscoveryConfigDAL.findById(discoveryId, tx);
    if (!discovery) {
      throw new NotFoundError({ message: DISCOVERY_JOB_NOT_FOUND });
    }

    const permission = await projectPermissionService.getProjectPermission({
      actor,
      projectId: discovery.projectId,
      type: ProjectType.CertificateManager
    });

    permission.assert({
      action: ProjectPermissionPkiDiscoveryActions.Read,
      subject: ProjectPermissionSub.PkiDiscovery
    });

    const scans = await pkiDiscoveryScanHistoryDAL.findByDiscoveryId(discoveryId, { offset, limit, tx });
    const totalCount = await pkiDiscoveryScanHistoryDAL.countByDiscoveryId(discoveryId, tx);

    return { scans: scans.map((scan) => settleScanRun(scan, discovery)), totalCount };
  };

  return {
    createDiscovery,
    updateDiscovery,
    deleteDiscovery,
    getDiscovery,
    listDiscoveries,
    getScanState,
    triggerScan,
    getLatestScan,
    getScanHistory
  };
};
