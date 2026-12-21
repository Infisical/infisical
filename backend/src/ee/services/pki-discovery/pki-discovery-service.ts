import { createMongoAbility, MongoQuery, subject as caslSubject } from "@casl/ability";
import pLimit from "p-limit";
import { z } from "zod";

import { ProjectType, TableName } from "@app/db/schemas";
import type { TActorContext } from "@app/domains/lib/actor-context";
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
import { ResourceLimit } from "@app/lib/resource-limits";
import { assertCertManagerOrgResourceLimit } from "@app/services/cert-manager-instance/cert-manager-resource-limit-fns";

import { TPkiDiscoveryConfigDALFactory } from "./pki-discovery-config-dal";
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
import { isScanInFlight } from "./pki-discovery-scan-run-fns";
import {
  formatTargetConfigIssue,
  NetworkTargetConfigSchema,
  selectsCaStoresWithoutImport
} from "./pki-discovery-schemas";
import {
  PkiDiscoveryType,
  TCreatePkiDiscoveryDTO,
  TDeletePkiDiscoveryDTO,
  TGetLatestScanDTO,
  TGetPkiDiscoveryDTO,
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

const SCAN_RATE_LIMIT_HOURS = 24;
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
    | "findScanStates"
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
  queuePkiDiscoveryScan: (discoveryId: string) => Promise<void>;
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
  queuePkiDiscoveryScan
}: TPkiDiscoveryServiceFactoryDep) => {
  // The scan fields and both flags come from one primary read: the UI stops polling once the flags clear, so results
  // from a replica that is behind would stay on screen. A job the primary no longer has was deleted, and is left out.
  const $attachScanState = async <T extends TDiscoveryEditableFields & { id: string }>(
    discoveries: T[],
    projectId: string,
    primary = pkiDiscoveryConfigDAL.primaryNode()
  ) => {
    if (!discoveries.length) return [];
    const scanStates = await pkiDiscoveryConfigDAL.findScanStates(
      projectId,
      discoveries.map(({ id }) => id),
      primary
    );
    const scanStateById = new Map(scanStates.map((scanState) => [scanState.id, scanState]));
    const inFlightIds = scanStates.filter(({ lastScanStatus }) => isScanInFlight(lastScanStatus)).map(({ id }) => id);
    return discoveries.flatMap((discovery) => {
      const scanState = scanStateById.get(discovery.id);
      if (!scanState) return [];
      return [
        {
          ...discovery,
          ...scanState,
          editVersion: discoveryEditVersion(discovery),
          scanInFlight: isScanInFlight(scanState.lastScanStatus),
          projectScanInFlight: inFlightIds.some((id) => id !== discovery.id)
        }
      ];
    });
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
        let message = `You can't use the ${connectionKind} connection with ID ${connectionId}.`;
        // The job already shows the names of its own connections, so only those are named here.
        if (hostType.widening && widened.has(connectionId)) {
          const [connection] = await connectionAccessService.findByIds([connectionId]);
          if (connection) {
            message = `${hostType.widening.edit} needs permission to use every connection on the job. You can't use the ${connectionKind} connection '${connection.name}'.`;
          }
        }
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
    existingConnectionIds,
    widenedConnectionIds
  }: {
    discoveryType: PkiDiscoveryType;
    targetConfig: TPkiDiscoveryTargetConfig;
    hasGateway: boolean;
    projectId: string;
    actor: TActorContext;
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
      actor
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

    try {
      // The scan state is read in the same transaction, so a delete right after the insert can't leave it missing.
      return await pkiDiscoveryConfigDAL.transaction(async (tx) => {
        const discovery = await pkiDiscoveryConfigDAL.create(
          {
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
          },
          tx
        );
        const [withScanState] = await $attachScanState([discovery], projectId, tx);
        return withScanState;
      });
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

    try {
      // The Connect checks above call KMS, so they run before the transaction against an unlocked read. Under the lock,
      // the saved job decides which connections needed one, and an edit that raced another is refused rather than
      // saved with a connection left unchecked.
      return await pkiDiscoveryConfigDAL.transaction(async (tx) => {
        const locked = await pkiDiscoveryConfigDAL.findByIdForUpdate(discoveryId, tx);
        if (!locked) {
          throw new NotFoundError({ message: DISCOVERY_JOB_NOT_FOUND });
        }
        if (expectedEditVersion !== undefined && discoveryEditVersion(locked) !== expectedEditVersion) {
          throw new ConflictError({ name: STALE_EDIT_ERROR_NAME, message: STALE_EDIT_MESSAGE });
        }
        if (validatedTargetConfig && existingConnectionIds) {
          const skippedEarlier = new Set(existingConnectionIds);
          const skippable = new Set(connectionsSkippingConnectCheck(locked.targetConfig));
          const unchecked = hostConnectionIds(discoveryType, validatedTargetConfig).some(
            (connectionId) => skippedEarlier.has(connectionId) && !skippable.has(connectionId)
          );
          if (unchecked) {
            throw new ConflictError({
              message: "The discovery job changed while your edit was being saved. Reload the job and try again."
            });
          }
        }
        const updatedDiscovery = await pkiDiscoveryConfigDAL.updateById(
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
        const [withScanState] = await $attachScanState([updatedDiscovery], updatedDiscovery.projectId, tx);
        return withScanState;
      });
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
    const discovery = await pkiDiscoveryConfigDAL.findById(discoveryId);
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

    await pkiDiscoveryConfigDAL.deleteById(discoveryId);

    return discovery;
  };

  const $attachConnections = async <T extends { discoveryType: string; targetConfig?: unknown }>(
    discoveries: T[],
    orgId: string
  ) => {
    const connectionIdsOf = (discovery: T) => hostConnectionIds(discovery.discoveryType, discovery.targetConfig);
    const connectionIds = [...new Set(discoveries.flatMap(connectionIdsOf))];
    const rows = connectionIds.length ? await connectionAccessService.findByIds(connectionIds, { orgId }) : [];
    const connectionsById = new Map(
      rows.map((row) => [row.id, { id: row.id, name: row.name, app: row.app as AppConnectionProvider }])
    );
    return discoveries.map((discovery) => ({
      ...discovery,
      connections: connectionIdsOf(discovery).flatMap((id) => {
        const connection = connectionsById.get(id);
        return connection ? [connection] : [];
      })
    }));
  };

  const getDiscovery = async ({ discoveryId, actor }: TGetPkiDiscoveryDTO) => {
    // A job just created may not have reached the replica yet.
    const discovery =
      (await pkiDiscoveryConfigDAL.findByIdWithInstallationCounts(discoveryId)) ??
      (await pkiDiscoveryConfigDAL.findByIdWithInstallationCounts(discoveryId, pkiDiscoveryConfigDAL.primaryNode()));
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
      const gateway = await gatewayReadService.findGatewayById({ gatewayId: discovery.gatewayId });
      if (gateway) {
        gatewayName = gateway.name;
      }
    } else if (discovery.gatewayPoolId) {
      const pool = await gatewayReadService.findPoolById({ poolId: discovery.gatewayPoolId });
      if (pool) {
        gatewayPoolName = pool.name;
      }
    }

    const [discoveryWithConnections] = await $attachConnections([discovery], actor.org.id);
    const withScanState = (await $attachScanState([discoveryWithConnections], discovery.projectId)).at(0);
    if (!withScanState) {
      throw new NotFoundError({ message: DISCOVERY_JOB_NOT_FOUND });
    }

    return { ...withScanState, gatewayName, gatewayPoolName };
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

    const discoveries = await pkiDiscoveryConfigDAL.findByProjectId(projectId, { offset, limit, search });
    const totalCount = await pkiDiscoveryConfigDAL.countByProjectId(projectId, { search });
    const withScanState = await $attachScanState(await $attachConnections(discoveries, actor.org.id), projectId);

    return {
      discoveries: withScanState,
      // The count can come from another replica, one that already left the deleted jobs out.
      totalCount: Math.max(totalCount - (discoveries.length - withScanState.length), withScanState.length)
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

    // lastScannedAt is set only by a completed scan, manual or scheduled, so a failed scan can be retried at once.
    if (discovery.lastScannedAt) {
      const allowedAt = new Date(discovery.lastScannedAt).getTime() + SCAN_RATE_LIMIT_HOURS * 60 * 60 * 1000;
      if (Date.now() < allowedAt) {
        const allowedAtMinute = new Date(Math.ceil(allowedAt / 60_000) * 60_000);
        throw new ForbiddenRequestError({
          message: `This job completed a scan less than ${SCAN_RATE_LIMIT_HOURS} hours ago. You can run a manual scan again after ${allowedAtMinute.toISOString().slice(0, 16).replace("T", " ")} UTC.`
        });
      }
    }

    const scanInProgress = "A scan is already in progress for this discovery job.";
    if (isScanInFlight(discovery.lastScanStatus)) throw new BadRequestError({ message: scanInProgress });

    const claimed = await pkiDiscoveryConfigDAL.claimScanSlot(discoveryId, discovery.projectId);
    if (!claimed) {
      const current = await pkiDiscoveryConfigDAL.findById(discoveryId, pkiDiscoveryConfigDAL.primaryNode());
      if (isScanInFlight(current?.lastScanStatus)) throw new BadRequestError({ message: scanInProgress });
      throw new BadRequestError({
        message: "Another scan is already running in this project. Only one concurrent scan per project is allowed."
      });
    }

    try {
      await queuePkiDiscoveryScan(discoveryId);
    } catch (error) {
      await pkiDiscoveryConfigDAL.releaseScanClaim(discoveryId, discovery.lastScanStatus ?? null);
      throw error;
    }

    return { message: "Scan queued successfully", name: discovery.name, projectId: discovery.projectId };
  };

  const getLatestScan = async ({ discoveryId, actor }: TGetLatestScanDTO) => {
    const discovery = await pkiDiscoveryConfigDAL.findById(discoveryId);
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

    const latestScan = await pkiDiscoveryScanHistoryDAL.findLatestByDiscoveryId(discoveryId);

    return latestScan || null;
  };

  const getScanHistory = async ({ discoveryId, offset, limit, actor }: TGetScanHistoryDTO) => {
    const discovery = await pkiDiscoveryConfigDAL.findById(discoveryId);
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

    const scans = await pkiDiscoveryScanHistoryDAL.findByDiscoveryId(discoveryId, { offset, limit });
    const totalCount = await pkiDiscoveryScanHistoryDAL.countByDiscoveryId(discoveryId);

    return { scans, totalCount };
  };

  return {
    createDiscovery,
    updateDiscovery,
    deleteDiscovery,
    getDiscovery,
    listDiscoveries,
    triggerScan,
    getLatestScan,
    getScanHistory
  };
};
