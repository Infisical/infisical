import { ReadFrom, TReadOptions } from "@app/domains/lib/data-access";
import { PermissionDeniedError, RuleViolationError } from "@app/domains/lib/errors";
import { AWSRegion } from "@app/domains/platform/app-connections/ce/module";
import { ConflictError } from "@app/lib/errors";

import { isScanInFlight } from "./pki-discovery-scan-run-fns";
import { DiscoveryTargetConfigInputSchema } from "./pki-discovery-schemas";
import { pkiDiscoveryServiceFactory } from "./pki-discovery-service";
import {
  PkiDiscoveryScanStatus,
  PkiDiscoveryType,
  TGetPkiDiscoveryDTO,
  TPkiDiscoveryTargetConfig,
  TTriggerPkiDiscoveryScanDTO,
  TUpdatePkiDiscoveryDTO
} from "./pki-discovery-types";

const CONNECTION_A = "6f9619ff-8b86-4d01-b42d-00c04fc964ff";
const CONNECTION_B = "7a9619ff-8b86-4d01-b42d-00c04fc964ff";
const actor = { org: { id: "org-1" } } as unknown as TUpdatePkiDiscoveryDTO["actor"];

const setup = (
  discoveryType: PkiDiscoveryType,
  targetConfig: TPkiDiscoveryTargetConfig,
  lockedTargetConfig: TPkiDiscoveryTargetConfig = targetConfig,
  {
    refusedConnectionId,
    refusal = () =>
      new PermissionDeniedError({
        denial: { action: "connect", subject: "app-connections", matchedRules: [] }
      }),
    lastScannedAt = null,
    deletedBeforeSave = false,
    canEdit = true,
    canRead = true
  }: {
    refusedConnectionId?: string;
    refusal?: () => Error;
    lastScannedAt?: Date | null;
    deletedBeforeSave?: boolean;
    canEdit?: boolean;
    canRead?: boolean;
  } = {}
) => {
  const connectForProject = vi.fn(async (_app: unknown, { connectionId }: { connectionId: string }) => {
    if (connectionId === refusedConnectionId) throw refusal();
    return { id: connectionId, name: connectionId, gatewayId: "gateway-1", gatewayPoolId: null };
  });
  const updateById = vi.fn(async (_id: string, update: unknown) => update);
  const job = {
    id: "job-1",
    projectId: "project-1",
    discoveryType,
    targetConfig,
    isActive: true,
    lastScannedAt,
    lastScanStatus: null
  };
  const service = pkiDiscoveryServiceFactory({
    pkiDiscoveryConfigDAL: {
      findById: vi.fn(async () => job),
      findByIdWithInstallationCounts: vi.fn(async () => job),
      findByIdForUpdate: vi.fn(async () =>
        deletedBeforeSave
          ? undefined
          : {
              id: "job-1",
              projectId: "project-1",
              discoveryType,
              targetConfig: lockedTargetConfig
            }
      ),
      transaction: vi.fn(async (run: (tx: unknown) => Promise<unknown>) => run("tx")),
      updateById,
      primaryNode: vi.fn(() => "primary"),
      claimScanSlot: vi.fn(async () => new Date()),
      findInFlightScans: vi.fn(async () => []),
      findScanTimes: vi.fn(
        async () => new Map([["job-1", { lastCompletedAt: lastScannedAt, lastFullScanAt: lastScannedAt }]])
      )
    },
    projectPermissionService: {
      getProjectPermission: vi.fn(async () => ({
        assert: ({ action }: { action: string }) => {
          if (action === "edit" && !canEdit) throw new PermissionDeniedError({ message: "You can't edit this job." });
        },
        can: ({ action }: { action: string }) => action !== "read" || canRead
      }))
    },
    gatewayReadService: { findGatewayById: vi.fn(async () => null) },
    connectionAccessService: {
      connectForProject,
      // Postgres returns uuids lower case whatever case the query used.
      findByIds: vi.fn(async (ids: string[]) =>
        ids.map((id) => ({ id: id.toLowerCase(), name: id === CONNECTION_B ? "prod-readonly" : id, app: "aws" }))
      )
    },
    queuePkiDiscoveryScan: vi.fn()
  } as unknown as Parameters<typeof pkiDiscoveryServiceFactory>[0]);

  const update = (next: TPkiDiscoveryTargetConfig) =>
    service.updateDiscovery({ discoveryId: "job-1", targetConfig: next, actor } as TUpdatePkiDiscoveryDTO);
  const checkedConnections = () => connectForProject.mock.calls.map(([, { connectionId }]) => connectionId).sort();
  return { service, update, checkedConnections, updateById };
};

describe("a job deleted while someone has it open", () => {
  test("a save says the job no longer exists, without an ID", async () => {
    const target = { connectionIds: [CONNECTION_A], regions: [AWSRegion.US_EAST_1] } as TPkiDiscoveryTargetConfig;
    const { update, updateById } = setup(PkiDiscoveryType.AwsAcm, target, target, { deletedBeforeSave: true });

    await expect(update(target)).rejects.toThrow(
      expect.objectContaining({ message: "This discovery job no longer exists. It may have been deleted." })
    );
    expect(updateById).not.toHaveBeenCalled();
  });
});

describe("updateDiscovery re-checks Connect on connections the job already uses", () => {
  const acm = (regions: AWSRegion[], connectionIds = [CONNECTION_A, CONNECTION_B]) =>
    ({ connectionIds, regions }) as TPkiDiscoveryTargetConfig;

  test("on every connection when AWS ACM regions widen", async () => {
    const { update, checkedConnections } = setup(PkiDiscoveryType.AwsAcm, acm([AWSRegion.US_EAST_1]));

    await update(acm([AWSRegion.US_EAST_1, AWSRegion.EU_WEST_1]));

    expect(checkedConnections()).toEqual([CONNECTION_A, CONNECTION_B]);
  });

  test("on no connection when AWS ACM regions narrow", async () => {
    const { update, checkedConnections } = setup(
      PkiDiscoveryType.AwsAcm,
      acm([AWSRegion.US_EAST_1, AWSRegion.EU_WEST_1])
    );

    await update(acm([AWSRegion.US_EAST_1]));

    expect(checkedConnections()).toEqual([]);
  });

  test("only on an added connection when AWS ACM regions stay the same", async () => {
    const { update, checkedConnections } = setup(PkiDiscoveryType.AwsAcm, acm([AWSRegion.US_EAST_1], [CONNECTION_A]));

    await update(acm([AWSRegion.US_EAST_1]));

    expect(checkedConnections()).toEqual([CONNECTION_B]);
  });

  test("refuses an edit that widens the regions the locked job holds when the earlier read saw no widening", async () => {
    const { update, checkedConnections, updateById } = setup(
      PkiDiscoveryType.AwsAcm,
      acm([AWSRegion.US_EAST_1, AWSRegion.EU_WEST_1]),
      acm([AWSRegion.US_EAST_1])
    );

    const attempt = update(acm([AWSRegion.US_EAST_1, AWSRegion.EU_WEST_1]));

    await expect(attempt).rejects.toThrow(
      "The discovery job changed while your edit was being saved. Reload the job and try again."
    );
    await expect(attempt).rejects.toMatchObject({ name: "Conflict" });
    expect(checkedConnections()).toEqual([]);
    expect(updateById).not.toHaveBeenCalled();
  });

  test("saves an edit through the locked transaction when the locked job matches the earlier read", async () => {
    const { update, updateById } = setup(PkiDiscoveryType.AwsAcm, acm([AWSRegion.US_EAST_1]));

    await update(acm([AWSRegion.US_EAST_1, AWSRegion.EU_WEST_1]));

    expect(updateById).toHaveBeenCalledWith(
      "job-1",
      expect.objectContaining({ targetConfig: acm([AWSRegion.US_EAST_1, AWSRegion.EU_WEST_1]) }),
      "tx"
    );
  });

  test("saves a narrowing edit when the locked job was widened by someone else", async () => {
    const { update, updateById } = setup(
      PkiDiscoveryType.AwsAcm,
      acm([AWSRegion.US_EAST_1]),
      acm([AWSRegion.US_EAST_1, AWSRegion.EU_WEST_1, AWSRegion.US_WEST_2])
    );

    await update(acm([AWSRegion.US_EAST_1]));

    expect(updateById).toHaveBeenCalled();
  });

  const kubernetes = (namespaces: string[]) =>
    ({ connectionIds: [CONNECTION_A, CONNECTION_B], namespaces }) as TPkiDiscoveryTargetConfig;

  test.each([
    ["a namespace is added", ["default"], ["default", "ingress-nginx"]],
    ["the job moves to every namespace", ["default"], []]
  ])("on every connection when Kubernetes namespaces widen (%s)", async (_case, previous, next) => {
    const { update, checkedConnections } = setup(PkiDiscoveryType.Kubernetes, kubernetes(previous));

    await update(kubernetes(next));

    expect(checkedConnections()).toEqual([CONNECTION_A, CONNECTION_B]);
  });

  test.each([
    ["a namespace is removed", ["default", "ingress-nginx"], ["default"]],
    ["the job moves from every namespace to one", [], ["default"]]
  ])("on no connection when Kubernetes namespaces narrow (%s)", async (_case, previous, next) => {
    const { update, checkedConnections } = setup(PkiDiscoveryType.Kubernetes, kubernetes(previous));

    await update(kubernetes(next));

    expect(checkedConnections()).toEqual([]);
  });

  test("names the AWS connection the editor can't use when a region is added", async () => {
    const { update, updateById } = setup(PkiDiscoveryType.AwsAcm, acm([AWSRegion.US_EAST_1]), undefined, {
      refusedConnectionId: CONNECTION_B
    });

    const refusal = update(acm([AWSRegion.US_EAST_1, AWSRegion.EU_WEST_1]));

    await expect(refusal).rejects.toThrow(PermissionDeniedError);
    await expect(refusal).rejects.toThrow(
      "Adding a region needs permission to use every connection on the job. You can't use the AWS connection 'prod-readonly'."
    );
    expect(updateById).not.toHaveBeenCalled();
  });

  test("names the Kubernetes connection the editor can't use when a namespace is added", async () => {
    const { update } = setup(PkiDiscoveryType.Kubernetes, kubernetes(["default"]), undefined, {
      refusedConnectionId: CONNECTION_B
    });

    await expect(update(kubernetes(["default", "ingress-nginx"]))).rejects.toThrow(
      "Scanning more namespaces needs permission to use every connection on the job. You can't use the Kubernetes connection 'prod-readonly'."
    );
  });

  test("names the connection when it belongs to a project the editor isn't a member of", async () => {
    const { update } = setup(PkiDiscoveryType.AwsAcm, acm([AWSRegion.US_EAST_1]), undefined, {
      refusedConnectionId: CONNECTION_B,
      refusal: () =>
        new PermissionDeniedError({
          name: "ProjectMembershipNotFound",
          message: "You are not a member of this project with ID project-2."
        })
    });

    const refusal = update(acm([AWSRegion.US_EAST_1, AWSRegion.EU_WEST_1]));

    await expect(refusal).rejects.toMatchObject({
      name: "PermissionDenied",
      message:
        "Adding a region needs permission to use every connection on the job. You can't use the AWS connection 'prod-readonly'."
    });
    await expect(refusal).rejects.toThrow(PermissionDeniedError);
  });

  test("keeps any other error from a connection the job already uses", async () => {
    const { update } = setup(PkiDiscoveryType.AwsAcm, acm([AWSRegion.US_EAST_1]), undefined, {
      refusedConnectionId: CONNECTION_B,
      refusal: () => new RuleViolationError({ message: "That connection belongs to another project." })
    });

    await expect(update(acm([AWSRegion.US_EAST_1, AWSRegion.EU_WEST_1]))).rejects.toThrow(
      "That connection belongs to another project."
    );
  });

  test.each([
    [
      "has no Connect permission",
      () =>
        new PermissionDeniedError({
          denial: { action: "connect", subject: "app-connections", matchedRules: [] }
        })
    ],
    [
      "isn't a member of the connection's project",
      () =>
        new PermissionDeniedError({
          name: "ProjectMembershipNotFound",
          message: "You are not a member of this project with ID project-2."
        })
    ]
  ])("names a connection the edit adds by ID when the editor %s", async (_case, refusal) => {
    const { update } = setup(PkiDiscoveryType.AwsAcm, acm([AWSRegion.US_EAST_1], [CONNECTION_A]), undefined, {
      refusedConnectionId: CONNECTION_B,
      refusal
    });

    const attempt = update(acm([AWSRegion.US_EAST_1, AWSRegion.EU_WEST_1]));

    await expect(attempt).rejects.toMatchObject({
      name: "PermissionDenied",
      message: `You can't use the AWS connection with ID ${CONNECTION_B}.`
    });
    await expect(attempt).rejects.toThrow(PermissionDeniedError);
  });
});

describe("a stale draft that would also fail a check that runs before the save", () => {
  const acm = (...regions: AWSRegion[]) => ({ connectionIds: [CONNECTION_B], regions }) as TPkiDiscoveryTargetConfig;
  const narrow = acm(AWSRegion.US_EAST_1);
  const wide = acm(AWSRegion.US_EAST_1, AWSRegion.EU_WEST_1);
  const STALE = { name: "StaleDiscoveryJobEdit" };
  const versionOf = async (target: TPkiDiscoveryTargetConfig, type = PkiDiscoveryType.AwsAcm) =>
    (await setup(type, target).service.getDiscovery({ discoveryId: "job-1", actor } as TGetPkiDiscoveryDTO))
      .editVersion;
  const save = (job: ReturnType<typeof setup>, edit: Partial<TUpdatePkiDiscoveryDTO>) =>
    job.service.updateDiscovery({ discoveryId: "job-1", actor, ...edit } as TUpdatePkiDiscoveryDTO);
  const withoutConnect = { refusedConnectionId: CONNECTION_B };

  test("is refused as stale when it restores a region someone removed and the editor has no Connect", async () => {
    const job = setup(PkiDiscoveryType.AwsAcm, narrow, narrow, withoutConnect);

    await expect(save(job, { targetConfig: wide, expectedEditVersion: await versionOf(wide) })).rejects.toMatchObject(
      STALE
    );
    expect(job.checkedConnections()).toEqual([]);
    expect(job.updateById).not.toHaveBeenCalled();
  });

  test("is refused as stale when its gateway is gone", async () => {
    const network = { domains: ["example.com"], ports: "443" } as TPkiDiscoveryTargetConfig;
    const job = setup(PkiDiscoveryType.Network, network);
    const edit = { targetConfig: network, gatewayId: "gateway-gone" };
    const old = { ...network, ports: "8443" } as TPkiDiscoveryTargetConfig;

    await expect(
      save(job, { ...edit, expectedEditVersion: await versionOf(old, PkiDiscoveryType.Network) })
    ).rejects.toMatchObject(STALE);
    await expect(save(job, edit)).rejects.toThrow("Gateway not found");
  });

  test.each([
    ["a current version", true],
    ["no version", false]
  ])("a region added without Connect is still refused for the connection with %s", async (_case, sendsVersion) => {
    const job = setup(PkiDiscoveryType.AwsAcm, narrow, narrow, withoutConnect);

    const attempt = save(job, {
      targetConfig: wide,
      expectedEditVersion: sendsVersion ? await versionOf(narrow) : undefined
    });

    await expect(attempt).rejects.toThrow(PermissionDeniedError);
    await expect(attempt).rejects.toThrow("You can't use the AWS connection 'prod-readonly'.");
  });

  test("a caller who can't edit the job isn't told that their version is stale", async () => {
    const job = setup(PkiDiscoveryType.AwsAcm, narrow, narrow, { canEdit: false });

    await expect(save(job, { targetConfig: wide, expectedEditVersion: "stale" })).rejects.toThrow(
      "You can't edit this job."
    );
  });

  test("is still refused under the lock when another save lands during the checks", async () => {
    const job = setup(PkiDiscoveryType.AwsAcm, wide, narrow);

    await expect(save(job, { targetConfig: wide, expectedEditVersion: await versionOf(wide) })).rejects.toMatchObject(
      STALE
    );
    expect(job.updateById).not.toHaveBeenCalled();
  });
});

describe("triggerScan", () => {
  const trigger = (lastScannedAt: Date | null) =>
    setup(PkiDiscoveryType.AwsAcm, { connectionIds: [CONNECTION_A], regions: [AWSRegion.US_EAST_1] }, undefined, {
      lastScannedAt
    }).service.triggerScan({ discoveryId: "job-1", actor } as TTriggerPkiDiscoveryScanDTO);

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-21T10:00:00Z"));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  test("refuses within 24 hours of the last completed scan and says when a manual scan is allowed", async () => {
    await expect(trigger(new Date("2026-12-21T08:30:20Z"))).rejects.toThrow(
      "This job completed a scan less than 24 hours ago. You can run a manual scan again after 2026-12-22 08:31 UTC."
    );
  });

  type TJobState = {
    isActive?: boolean;
    lastScannedAt?: Date | null;
    lastScanStatus?: PkiDiscoveryScanStatus | null;
    updatedAt?: Date;
  };
  const PRIMARY = "primary";
  const IN_PROGRESS = "A scan is already in progress for this discovery job.";
  const OTHER_JOB_RUNNING =
    "Another discovery job is running or waiting to start a scan. Wait for it to finish, then try again.";

  const scanOf = ({
    primary,
    replica = primary,
    claimed = true,
    afterLostClaim = primary
  }: {
    primary: TJobState;
    replica?: TJobState;
    claimed?: boolean;
    afterLostClaim?: TJobState;
  }) => {
    const row = (state: TJobState) => ({
      id: "job-1",
      projectId: "project-1",
      name: "acm",
      discoveryType: PkiDiscoveryType.AwsAcm,
      isActive: true,
      lastScannedAt: null,
      lastScanStatus: null,
      updatedAt: new Date(),
      ...state
    });
    let claimTried = false;
    const queuePkiDiscoveryScan = vi.fn();
    const service = pkiDiscoveryServiceFactory({
      pkiDiscoveryConfigDAL: {
        findById: vi.fn(async (_id: string, tx?: unknown) => {
          if (tx !== PRIMARY) return row(replica);
          return row(primary);
        }),
        findInFlightScans: vi.fn(async (_projectId: string, tx: unknown) => {
          const current = claimTried ? afterLostClaim : primary;
          return [row(tx === PRIMARY ? current : replica)].filter(isScanInFlight);
        }),
        primaryNode: vi.fn(() => PRIMARY),
        claimScanSlot: vi.fn(async () => {
          claimTried = true;
          return claimed ? new Date() : null;
        }),
        findScanTimes: vi.fn(async (_ids: string[], tx: unknown) => {
          const lastScannedAt = row(tx === PRIMARY ? primary : replica).lastScannedAt ?? null;
          return new Map([["job-1", { lastCompletedAt: lastScannedAt, lastFullScanAt: lastScannedAt }]]);
        })
      },
      projectPermissionService: {
        getProjectPermission: vi.fn(async () => ({ assert: vi.fn() }))
      },
      queuePkiDiscoveryScan
    } as unknown as Parameters<typeof pkiDiscoveryServiceFactory>[0]);
    const run = () => service.triggerScan({ discoveryId: "job-1", actor } as TTriggerPkiDiscoveryScanDTO);
    return { run, queuePkiDiscoveryScan };
  };

  test("queues a scan for a job with no scan in flight", async () => {
    const { run, queuePkiDiscoveryScan } = scanOf({ primary: {} });

    await expect(run()).resolves.toMatchObject({ message: "Scan queued successfully" });
    expect(queuePkiDiscoveryScan).toHaveBeenCalledTimes(1);
  });

  test.each([PkiDiscoveryScanStatus.Pending, PkiDiscoveryScanStatus.Running])(
    "refuses a second scan while this job's scan is %s",
    async (lastScanStatus) => {
      const { run, queuePkiDiscoveryScan } = scanOf({ primary: { lastScanStatus } });

      await expect(run()).rejects.toThrow(IN_PROGRESS);
      expect(queuePkiDiscoveryScan).not.toHaveBeenCalled();
    }
  );

  test.each([
    [PkiDiscoveryScanStatus.Pending, 19, false],
    [PkiDiscoveryScanStatus.Running, 19, false],
    [PkiDiscoveryScanStatus.Pending, 21, true],
    [PkiDiscoveryScanStatus.Running, 21, true]
  ])("a job an older release left %s for %i hours can be run again: %s", async (lastScanStatus, hours, runs) => {
    const { run, queuePkiDiscoveryScan } = scanOf({
      primary: { lastScanStatus, updatedAt: new Date(Date.now() - hours * 60 * 60 * 1000) }
    });

    if (runs) await expect(run()).resolves.toMatchObject({ message: "Scan queued successfully" });
    else await expect(run()).rejects.toThrow(IN_PROGRESS);
    expect(queuePkiDiscoveryScan).toHaveBeenCalledTimes(runs ? 1 : 0);
  });

  test.each([
    ["this job's scan is pending", { lastScanStatus: PkiDiscoveryScanStatus.Pending }, IN_PROGRESS],
    ["this job's scan is running", { lastScanStatus: PkiDiscoveryScanStatus.Running }, IN_PROGRESS],
    [
      "this job completed a scan an hour ago",
      { lastScannedAt: new Date("2026-12-21T09:00:00Z"), lastScanStatus: PkiDiscoveryScanStatus.Completed },
      "This job completed a scan less than 24 hours ago. You can run a manual scan again after 2026-12-22 09:00 UTC."
    ],
    ["the job was paused", { isActive: false }, "This discovery job is paused, so it can't run a scan."]
  ])("refuses when the primary shows %s and the replica hasn't caught up", async (_case, primary, message) => {
    const { run, queuePkiDiscoveryScan } = scanOf({ primary, replica: {} });

    await expect(run()).rejects.toThrow(message);
    expect(queuePkiDiscoveryScan).not.toHaveBeenCalled();
  });

  test("says a scan is in progress when a concurrent click on the same job claimed the slot first", async () => {
    const { run, queuePkiDiscoveryScan } = scanOf({
      primary: {},
      claimed: false,
      afterLostClaim: { lastScanStatus: PkiDiscoveryScanStatus.Pending }
    });

    await expect(run()).rejects.toThrow(IN_PROGRESS);
    expect(queuePkiDiscoveryScan).not.toHaveBeenCalled();
  });

  test("says another job is scanning when one holds the slot", async () => {
    const { run, queuePkiDiscoveryScan } = scanOf({ primary: {}, claimed: false });

    await expect(run()).rejects.toThrow(OTHER_JOB_RUNNING);
    expect(queuePkiDiscoveryScan).not.toHaveBeenCalled();
  });
});

describe("a job saved before connection IDs were lower-cased", () => {
  const legacy = {
    connectionIds: [CONNECTION_A.toUpperCase()],
    regions: [AWSRegion.US_EAST_1]
  } as TPkiDiscoveryTargetConfig;

  test("the job's page still lists its connection", async () => {
    const { service } = setup(PkiDiscoveryType.AwsAcm, legacy);

    const discovery = await service.getDiscovery({ discoveryId: "job-1", actor } as TGetPkiDiscoveryDTO);

    expect(discovery.connections?.map(({ id }) => id)).toEqual([CONNECTION_A]);
  });

  test("an edit that sends the saved target unchanged needs no Connect", async () => {
    const { update, checkedConnections } = setup(PkiDiscoveryType.AwsAcm, legacy);

    await update(legacy);

    expect(checkedConnections()).toEqual([]);
  });
});

describe("a save from an edit sheet that loaded an older version of the job", () => {
  const STALE =
    "This discovery job changed after you opened it. Your changes weren't saved. Review the latest version and save again.";
  const saved = {
    id: "job-1",
    projectId: "project-1",
    name: "acm",
    description: null as string | null,
    discoveryType: PkiDiscoveryType.AwsAcm,
    targetConfig: { connectionIds: [CONNECTION_A], regions: [AWSRegion.US_EAST_1] } as TPkiDiscoveryTargetConfig,
    isAutoScanEnabled: true,
    scanIntervalDays: 7 as number | null,
    gatewayId: null,
    gatewayPoolId: null,
    isActive: true,
    lastScanStatus: null as string | null,
    lastScannedAt: null as Date | null,
    updatedAt: new Date("2026-12-21T09:00:00Z")
  };
  type TRow = typeof saved;

  const jobs = ({ replica = saved, locked = replica }: { replica?: TRow; locked?: TRow } = {}) => {
    const updateById = vi.fn(async (_id: string, update: Partial<TRow>) => ({
      ...locked,
      ...Object.fromEntries(Object.entries(update).filter(([, value]) => value !== undefined))
    }));
    const service = pkiDiscoveryServiceFactory({
      pkiDiscoveryConfigDAL: {
        findById: vi.fn(async () => replica),
        findByIdWithInstallationCounts: vi.fn(async () => replica),
        findByProjectId: vi.fn(async () => [replica]),
        countByProjectId: vi.fn(async () => 1),
        findInFlightScans: vi.fn(async () => []),
        findScanTimes: vi.fn(async () => new Map()),
        findByIdForUpdate: vi.fn(async () => locked),
        transaction: vi.fn(async (run: (tx: unknown) => Promise<unknown>) => run("tx")),
        updateById,
        primaryNode: vi.fn(() => "primary")
      },
      projectPermissionService: { getProjectPermission: vi.fn(async () => ({ assert: vi.fn(), can: () => true })) },
      connectionAccessService: {
        connectForProject: vi.fn(async (_app: unknown, { connectionId }: { connectionId: string }) => ({
          id: connectionId,
          name: connectionId
        })),
        findByIds: vi.fn(async (ids: string[]) => ids.map((id) => ({ id, name: id, app: "aws" })))
      }
    } as unknown as Parameters<typeof pkiDiscoveryServiceFactory>[0]);
    const openedVersion = async () =>
      (await service.getDiscovery({ discoveryId: "job-1", actor } as TGetPkiDiscoveryDTO)).editVersion;
    const save = (edit: Partial<TUpdatePkiDiscoveryDTO> & { expectedEditVersion?: string }) =>
      service.updateDiscovery({ discoveryId: "job-1", actor, ...edit } as TUpdatePkiDiscoveryDTO);
    return { service, updateById, openedVersion, save };
  };

  test("saves when nobody saved the job since the sheet loaded it", async () => {
    const { openedVersion, save, updateById } = jobs();

    await save({ description: "mine", expectedEditVersion: await openedVersion() });

    expect(updateById).toHaveBeenCalledTimes(1);
  });

  test.each([
    ["changed the description", { description: "theirs" }],
    [
      "added a region",
      { targetConfig: { ...saved.targetConfig, regions: [AWSRegion.US_EAST_1, AWSRegion.US_WEST_2] } }
    ],
    ["paused the job", { isActive: false }],
    ["turned off scheduled scans", { isAutoScanEnabled: false, scanIntervalDays: null }]
  ])("refuses when another editor %s after the sheet loaded the job", async (_case, theirs) => {
    const { openedVersion, save, updateById } = jobs({ locked: { ...saved, ...theirs } as TRow });

    const attempt = save({ description: "mine", expectedEditVersion: await openedVersion() });

    await expect(attempt).rejects.toThrow(ConflictError);
    await expect(attempt).rejects.toThrow(STALE);
    await expect(attempt).rejects.toMatchObject({ name: "StaleDiscoveryJobEdit" });
    expect(updateById).not.toHaveBeenCalled();
  });

  test("saves when only a scan ran since the sheet loaded the job", async () => {
    const { openedVersion, save, updateById } = jobs({
      locked: {
        ...saved,
        lastScanStatus: PkiDiscoveryScanStatus.Completed,
        lastScannedAt: new Date("2026-12-21T09:30:00Z"),
        updatedAt: new Date("2026-12-21T09:30:00Z")
      }
    });

    await save({ description: "mine", expectedEditVersion: await openedVersion() });

    expect(updateById).toHaveBeenCalledTimes(1);
  });

  test("a scan status write leaves editVersion unchanged", async () => {
    const before = await jobs().openedVersion();
    const after = await jobs({
      replica: { ...saved, lastScanStatus: PkiDiscoveryScanStatus.Running, updatedAt: new Date() }
    }).openedVersion();

    expect(before).toEqual(expect.any(String));
    expect(after).toEqual(before);
  });

  test("saves when the database returns the target's keys in another order", async () => {
    const { openedVersion, save, updateById } = jobs({
      locked: {
        ...saved,
        targetConfig: { regions: [AWSRegion.US_EAST_1], connectionIds: [CONNECTION_A] } as TPkiDiscoveryTargetConfig
      }
    });

    await save({ description: "mine", expectedEditVersion: await openedVersion() });

    expect(updateById).toHaveBeenCalledTimes(1);
  });

  test("decides on the locked row when the replica still shows the version the sheet loaded", async () => {
    const { openedVersion, save, updateById } = jobs({ locked: { ...saved, name: "renamed" } });

    await expect(save({ expectedEditVersion: await openedVersion() })).rejects.toThrow(STALE);
    expect(updateById).not.toHaveBeenCalled();
  });

  test("saves a request without expectedEditVersion as before, so API callers don't break", async () => {
    const { save, updateById } = jobs({ locked: { ...saved, description: "theirs" } });

    await save({ description: "mine" });

    expect(updateById).toHaveBeenCalledTimes(1);
  });

  test("the list, the job and the saved job report the same version for the same fields", async () => {
    const { service, openedVersion, save } = jobs();
    const { discoveries } = await service.listDiscoveries({ projectId: "project-1", actor } as Parameters<
      typeof service.listDiscoveries
    >[0]);
    const opened = await openedVersion();

    const updated = await save({ isAutoScanEnabled: true, scanIntervalDays: 7, expectedEditVersion: opened });

    expect(opened).toEqual(expect.any(String));
    expect(discoveries[0].editVersion).toEqual(opened);
    expect(updated.editVersion).toEqual(opened);
  });
});

describe("the job list and job page while the replica is behind the primary", () => {
  const { Completed, Failed, Pending, Running } = PkiDiscoveryScanStatus;
  const GONE = "This discovery job no longer exists. It may have been deleted.";
  const target = (...connectionIds: string[]) => ({ connectionIds, regions: [AWSRegion.US_EAST_1] });
  const job = (id: string, fields: Record<string, unknown> = {}) => ({
    id,
    projectId: "project-1",
    name: id,
    description: null,
    discoveryType: PkiDiscoveryType.AwsAcm,
    targetConfig: target(CONNECTION_A),
    isAutoScanEnabled: false,
    scanIntervalDays: null,
    gatewayId: null,
    gatewayPoolId: null,
    isActive: true,
    lastScanStatus: null as string | null,
    lastScanJobId: null,
    lastScanMessage: null,
    lastScannedAt: null,
    updatedAt: new Date(),
    ...fields
  });
  type TRun = { id: string; status: string; startedAt: Date };
  type TNode = { jobs?: ReturnType<typeof job>[]; connections?: string[]; runs?: TRun[]; gatewayName?: string };

  // A read with no handle goes to the replica; the primary handle and a transaction read the primary.
  const databases = (primary: TNode, replica: TNode, listed: (id: string) => boolean = () => true) => {
    const at = (node?: unknown) => (node ? primary : replica);
    const jobsAt = (node?: unknown) => at(node).jobs ?? [];
    const namedGateway = (options?: TReadOptions) => {
      const { gatewayName } = at(options?.readFrom === ReadFrom.Primary);
      return gatewayName ? { name: gatewayName } : null;
    };
    const findJob = async (id: string, node?: unknown) => jobsAt(node).find((row) => row.id === id);
    const findInFlightScans = vi.fn(async (_projectId: string, node: unknown) =>
      jobsAt(node).filter(({ lastScanStatus }) => lastScanStatus === Pending || lastScanStatus === Running)
    );
    const service = pkiDiscoveryServiceFactory({
      pkiDiscoveryConfigDAL: {
        findById: findJob,
        findByIdForUpdate: findJob,
        findByIdWithInstallationCounts: findJob,
        findByProjectId: async (_projectId: string, { tx, limit }: { tx?: unknown; limit?: number }) =>
          jobsAt(tx)
            .filter(({ id }) => listed(id))
            .slice(0, limit),
        countByProjectId: async (_projectId: string, { tx }: { tx?: unknown }) =>
          jobsAt(tx).filter(({ id }) => listed(id)).length,
        updateById: async (id: string, update: Record<string, unknown>) => {
          const row = primary.jobs?.find((saved) => saved.id === id);
          return Object.assign(
            row as object,
            { updatedAt: new Date() },
            Object.fromEntries(Object.entries(update).filter(([, value]) => value !== undefined))
          );
        },
        create: async (fields: Record<string, unknown>) => {
          const row = job("job-new", fields);
          primary.jobs?.push(row);
          return row;
        },
        deleteById: async (id: string) => {
          primary.jobs?.splice(
            primary.jobs.findIndex((row) => row.id === id),
            1
          );
        },
        transaction: async (run: (tx: unknown) => Promise<unknown>) => run("tx"),
        findInFlightScans,
        findScanTimes: async (ids: string[], tx: unknown) =>
          new Map(
            jobsAt(tx)
              .filter(({ id }) => ids.includes(id))
              .map(({ id, lastScannedAt }) => [id, { lastCompletedAt: lastScannedAt, lastFullScanAt: lastScannedAt }])
          ),
        primaryNode: () => "primary"
      },
      pkiDiscoveryScanHistoryDAL: {
        findByDiscoveryId: async (_id: string, { tx }: { tx?: unknown }) => at(tx).runs,
        countByDiscoveryId: async (_id: string, tx?: unknown) => at(tx).runs?.length,
        findLatestByDiscoveryId: async (_id: string, tx?: unknown) => at(tx).runs?.[0]
      },
      licenseService: { getPlan: async () => ({ has: () => true }) },
      projectPermissionService: { getProjectPermission: async () => ({ assert: () => {}, can: () => true }) },
      connectionAccessService: {
        connectForProject: async (_app: unknown, { connectionId }: { connectionId: string }) => ({ id: connectionId }),
        findByIds: async (ids: string[], _filter: unknown, options?: TReadOptions) =>
          (at(options?.readFrom === ReadFrom.Primary).connections ?? [])
            .filter((id) => ids.includes(id))
            .map((id) => ({ id, name: `name-${id}`, app: "aws", orgId: "org-1" }))
      },
      gatewayReadService: {
        findGatewayById: async (_input: unknown, options?: TReadOptions) => namedGateway(options),
        findPoolById: async (_input: unknown, options?: TReadOptions) => namedGateway(options)
      },
      hasQueuedScan: async () => true
    } as unknown as Parameters<typeof pkiDiscoveryServiceFactory>[0]);
    return {
      findInFlightScans,
      list: (limit?: number) =>
        service.listDiscoveries({ projectId: "project-1", limit, actor } as Parameters<
          typeof service.listDiscoveries
        >[0]),
      get: (discoveryId: string) => service.getDiscovery({ discoveryId, actor } as TGetPkiDiscoveryDTO),
      create: () =>
        service.createDiscovery({
          projectId: "project-1",
          name: "acm",
          discoveryType: PkiDiscoveryType.AwsAcm,
          targetConfig: target(CONNECTION_A),
          actor
        } as Parameters<typeof service.createDiscovery>[0]),
      save: (edit: Partial<TUpdatePkiDiscoveryDTO>) =>
        service.updateDiscovery({ discoveryId: "job-1", actor, ...edit } as TUpdatePkiDiscoveryDTO),
      remove: (discoveryId: string) =>
        service.deleteDiscovery({ discoveryId, actor } as Parameters<typeof service.deleteDiscovery>[0]),
      runs: (discoveryId: string) =>
        service.getScanHistory({ discoveryId, actor } as Parameters<typeof service.getScanHistory>[0]),
      latestRun: (discoveryId: string) =>
        service.getLatestScan({ discoveryId, actor } as Parameters<typeof service.getLatestScan>[0])
    };
  };
  const connection = (id: string) => ({ id, name: `name-${id}`, app: "aws" });

  const completed = {
    lastScanStatus: Completed,
    lastScanJobId: "scan-2",
    lastScanMessage: "One region was skipped.",
    lastScannedAt: new Date("2026-12-21T09:00:00Z")
  };
  const failed = { lastScanStatus: Failed, lastScanJobId: "scan-2", lastScanMessage: "Access denied." };

  test.each([
    ["a completed scan", "it running", completed, { lastScanStatus: Running }],
    ["a failed scan", "it pending", failed, { lastScanStatus: Pending }],
    ["a failed scan", "an earlier completed scan", failed, { lastScanStatus: Completed }],
    ["a running scan", "an earlier completed scan", { lastScanStatus: Running }, completed],
    ["no scan after a released claim", "it pending", {}, { lastScanStatus: Pending }]
  ])("reports %s when the replica still shows %s", async (_now, _then, current, stale) => {
    const { list, get, save } = databases({ jobs: [job("job-1", current)] }, { jobs: [job("job-1", stale)] });
    const { lastScanStatus, lastScanJobId, lastScanMessage, lastScannedAt } = job("job-1", current);
    const expected = {
      lastScanStatus,
      lastScanJobId,
      lastScanMessage,
      lastScannedAt,
      scanInFlight: lastScanStatus === Running,
      otherScanInFlight: false
    };

    expect((await list()).discoveries).toEqual([expect.objectContaining(expected)]);
    expect(await get("job-1")).toMatchObject(expected);
    expect(await save({ isActive: false })).toMatchObject(expected);
  });

  test.each([
    [Pending, 19, true],
    [Running, 19, true],
    [Pending, 21, false],
    [Running, 21, false]
  ])(
    "a job an older release left %s for %i hours is reported in flight: %s",
    async (lastScanStatus, hours, scanInFlight) => {
      const updatedAt = new Date(Date.now() - hours * 60 * 60 * 1000);
      const { list, get } = databases({ jobs: [job("job-1", { lastScanStatus, updatedAt })] }, {});

      expect((await list()).discoveries[0].scanInFlight).toBe(scanInFlight);
      expect((await get("job-1")).scanInFlight).toBe(scanInFlight);
    }
  );

  test.each([
    [Pending, 19, true],
    [Running, 19, true],
    [Pending, 21, false],
    [Running, 21, false]
  ])(
    "an edit neither restarts nor clears a scan left %s for %i hours, still in flight: %s",
    async (lastScanStatus, hours, scanInFlight) => {
      const lastScanQueuedAt = new Date(Date.now() - hours * 60 * 60 * 1000);
      const { save, get } = databases({ jobs: [job("job-1", { lastScanStatus, lastScanQueuedAt })] }, {});

      const expected = { lastScanStatus: scanInFlight ? lastScanStatus : Failed, lastScanQueuedAt, scanInFlight };
      expect(await save({ description: "mine" })).toMatchObject(expected);
      expect(await get("job-1")).toMatchObject(expected);
    }
  );

  test("a list refetched after a save shows it, so the next save doesn't send the old version", async () => {
    const { list, get, save } = databases({ jobs: [job("job-1")] }, { jobs: [job("job-1")] });

    const saved = await save({ description: "mine" });
    const [listed] = (await list()).discoveries;

    expect(listed).toMatchObject({ description: "mine", editVersion: saved.editVersion });
    expect((await get("job-1")).editVersion).toBe(saved.editVersion);
    await expect(save({ description: "mine again", expectedEditVersion: listed.editVersion })).resolves.toMatchObject({
      description: "mine again"
    });
  });

  test("a deleted job leaves the page and the total together, and its page says it no longer exists", async () => {
    const jobs = [job("job-1"), job("job-deleted"), job("job-2")];
    const { list, get, remove } = databases({ jobs: [...jobs] }, { jobs });

    await remove("job-deleted");

    const { discoveries, totalCount } = await list(2);
    expect(discoveries.map(({ id }) => id)).toEqual(["job-1", "job-2"]);
    expect(totalCount).toBe(2);
    await expect(get("job-deleted")).rejects.toThrow(GONE);
  });

  test("a job just created is listed, opens, shows its runs and can be deleted", async () => {
    const { create, list, get, runs, latestRun, remove } = databases(
      { jobs: [job("job-1", { lastScanStatus: Running })], connections: [CONNECTION_A], runs: [] },
      { jobs: [job("job-1")] }
    );

    const created = await create();

    expect(created).toMatchObject({
      connections: [connection(CONNECTION_A)],
      scanInFlight: false,
      otherScanInFlight: true
    });
    expect(await get(created.id)).toMatchObject({
      editVersion: created.editVersion,
      connections: created.connections
    });
    const { discoveries, totalCount } = await list();
    expect(discoveries.map(({ id }) => id)).toEqual(["job-1", created.id]);
    expect(totalCount).toBe(2);
    expect(await runs(created.id)).toEqual({ scans: [], totalCount: 0 });
    expect(await latestRun(created.id)).toBeNull();
    await expect(remove(created.id)).resolves.toMatchObject({ id: created.id });
  });

  test("a save that swaps connections returns the new ones, even one a replica doesn't have yet", async () => {
    const { list, get, save } = databases(
      { jobs: [job("job-1")], connections: [CONNECTION_A, CONNECTION_B] },
      { jobs: [job("job-1")], connections: [CONNECTION_A] }
    );

    const saved = await save({ targetConfig: target(CONNECTION_B) as TPkiDiscoveryTargetConfig });

    expect(saved.connections).toEqual([connection(CONNECTION_B)]);
    expect((await get("job-1")).connections).toEqual(saved.connections);
    expect((await list()).discoveries[0].connections).toEqual(saved.connections);
  });

  test("a save that leaves the target alone returns the connections the job already has", async () => {
    const node = () => ({ jobs: [job("job-1")], connections: [CONNECTION_A] });
    const { save } = databases(node(), node());

    expect((await save({ description: "mine" })).connections).toEqual([connection(CONNECTION_A)]);
  });

  test.each([
    ["gateway", { gatewayId: "gateway-1" }, "gatewayName"],
    ["gateway pool", { gatewayPoolId: "pool-1" }, "gatewayPoolName"]
  ])("the job page shows the name of a %s the replica doesn't have yet", async (_case, attached, field) => {
    const jobs = [job("job-1", attached)];
    const { get } = databases({ jobs, gatewayName: "edge" }, { jobs });

    expect(await get("job-1")).toMatchObject({ [field]: "edge" });
  });

  test("a finished scan's run is in the history the page refetches once", async () => {
    const finishedRun = (id: string) => ({ id, status: Completed as string, startedAt: new Date() });
    const { runs, latestRun } = databases(
      { jobs: [job("job-1", completed)], runs: [finishedRun("finished"), finishedRun("earlier")] },
      { jobs: [job("job-1", completed)], runs: [{ ...finishedRun("running"), status: Running }] }
    );

    const history = await runs("job-1");
    expect(history.scans.map(({ id }) => id)).toEqual(["finished", "earlier"]);
    expect(history.totalCount).toBe(2);
    expect(await latestRun("job-1")).toMatchObject({ id: "finished", status: Completed });
  });

  test("a scan flags the project on every other job, also when its own job isn't on the page", async () => {
    const jobs = [job("job-1"), job("job-2", { lastScanStatus: Running })];
    const flags = async (listed?: (id: string) => boolean) =>
      (await databases({ jobs }, { jobs: [] }, listed).list()).discoveries.map(
        ({ id, scanInFlight, otherScanInFlight }) => ({ id, scanInFlight, otherScanInFlight })
      );
    const other = { id: "job-1", scanInFlight: false, otherScanInFlight: true };

    expect(await flags()).toEqual([other, { id: "job-2", scanInFlight: true, otherScanInFlight: false }]);
    expect(await flags((id) => id === "job-1")).toEqual([other]);
  });

  test("the scans in flight are read once however many jobs are listed, and not at all for none", async () => {
    const full = databases({ jobs: [job("job-1"), job("job-2"), job("job-3")] }, {});
    const empty = databases({}, {});

    await full.list();

    expect(full.findInFlightScans).toHaveBeenCalledTimes(1);
    expect(await empty.list()).toEqual({ discoveries: [], totalCount: 0 });
    expect(empty.findInFlightScans).not.toHaveBeenCalled();
  });
});

describe("the 403 details for a connection an editor can't use", () => {
  const ruleFor = (connectionId: string, inverted = false) => ({
    action: "connect",
    subject: "app-connections",
    inverted,
    conditions: { connectionId: { $eq: connectionId } }
  });

  const refusedWith = async (matchedRules: unknown[], saved: string[], next: string[]) => {
    const { update } = setup(
      PkiDiscoveryType.AwsAcm,
      { connectionIds: saved, regions: [AWSRegion.US_EAST_1] } as TPkiDiscoveryTargetConfig,
      undefined,
      {
        refusedConnectionId: CONNECTION_B,
        refusal: () =>
          new PermissionDeniedError({
            denial: {
              action: "connect",
              subject: "app-connections",
              subjectFields: { connectionId: CONNECTION_B },
              matchedRules: matchedRules as never
            }
          })
      }
    );
    const error = await update({ connectionIds: next, regions: [AWSRegion.US_EAST_1, AWSRegion.EU_WEST_1] } as never)
      .then(() => undefined)
      .catch((caught: PermissionDeniedError) => caught);
    return error;
  };

  test("leaves out the rule for the connection the editor can use when a region is added", async () => {
    const error = await refusedWith(
      [ruleFor(CONNECTION_A)],
      [CONNECTION_A, CONNECTION_B],
      [CONNECTION_A, CONNECTION_B]
    );

    expect(error?.message).toContain("'prod-readonly'");
    expect(error?.details).toEqual([]);
    expect(error?.denial?.matchedRules).toEqual([]);
  });

  test("keeps a rule that forbids the refused connection and a rule with no conditions", async () => {
    const unconditional = { action: "connect", subject: "app-connections", inverted: true };
    const error = await refusedWith(
      [ruleFor(CONNECTION_A), ruleFor(CONNECTION_B, true), unconditional],
      [CONNECTION_A, CONNECTION_B],
      [CONNECTION_A, CONNECTION_B]
    );

    expect(error?.details).toEqual([ruleFor(CONNECTION_B, true), unconditional]);
  });

  test("describes the refused connection when the edit adds it", async () => {
    const error = await refusedWith([ruleFor(CONNECTION_A)], [CONNECTION_A], [CONNECTION_A, CONNECTION_B]);

    expect(error?.message).toBe(`You can't use the AWS connection with ID ${CONNECTION_B}.`);
    expect(error?.details).toEqual([]);
  });
});

vi.mock("@app/services/cert-manager-instance/cert-manager-resource-limit-fns", () => ({
  assertCertManagerOrgResourceLimit: vi.fn(async () => {})
}));

describe("a save when another read fails", () => {
  const target = (...connectionIds: string[]) =>
    ({ connectionIds, regions: [AWSRegion.US_EAST_1] }) as TPkiDiscoveryTargetConfig;
  const saved = {
    id: "job-1",
    projectId: "project-1",
    name: "acm",
    discoveryType: PkiDiscoveryType.AwsAcm,
    targetConfig: target(CONNECTION_A),
    isAutoScanEnabled: false,
    isActive: true,
    lastScanStatus: null,
    updatedAt: new Date()
  };
  const OTHER_READS = ["connectionNames", "scansInFlight", "scanTimes"] as const;

  // Every read a response needs fails when named in `broken`, or once the write has committed when that is set.
  const world = ({
    broken,
    breaksAfterWrite = false,
    locked = saved
  }: { broken?: (typeof OTHER_READS)[number]; breaksAfterWrite?: boolean; locked?: typeof saved } = {}) => {
    let written = false;
    const read =
      <T>(name: (typeof OTHER_READS)[number], value: T) =>
      async () => {
        if (name === broken || (breaksAfterWrite && written)) throw new Error(`${name} failed`);
        return value;
      };
    const write = vi.fn(async (row: unknown) => {
      written = true;
      return row;
    });
    const service = pkiDiscoveryServiceFactory({
      pkiDiscoveryConfigDAL: {
        findById: async () => saved,
        findByIdForUpdate: async () => locked,
        findInFlightScanIds: read("scansInFlight", []),
        findInFlightScans: read("scansInFlight", []),
        findScanTimes: read("scanTimes", new Map()),
        create: (row: object) => write({ ...saved, ...row }),
        updateById: (_id: string, edit: object) =>
          write({ ...locked, ...Object.fromEntries(Object.entries(edit).filter(([, value]) => value !== undefined)) }),
        transaction: async (run: (tx: unknown) => Promise<unknown>) => run("tx"),
        primaryNode: () => "primary"
      },
      licenseService: { getPlan: async () => ({ has: () => true }) },
      projectPermissionService: { getProjectPermission: async () => ({ assert: () => {}, can: () => true }) },
      connectionAccessService: {
        connectForProject: async (_app: unknown, { connectionId }: { connectionId: string }) => ({ id: connectionId }),
        findByIds: async (ids: string[]) =>
          read(
            "connectionNames",
            ids.map((id) => ({ id, name: `name-${id}`, app: "aws" }))
          )()
      }
    } as unknown as Parameters<typeof pkiDiscoveryServiceFactory>[0]);
    const saves = {
      create: () =>
        service.createDiscovery({
          projectId: "project-1",
          name: "acm",
          discoveryType: PkiDiscoveryType.AwsAcm,
          targetConfig: target(CONNECTION_A),
          actor
        } as Parameters<typeof service.createDiscovery>[0]),
      update: () =>
        service.updateDiscovery({ discoveryId: "job-1", description: "mine", actor } as TUpdatePkiDiscoveryDTO)
    };
    return { saves, write };
  };

  test.each((["create", "update"] as const).flatMap((save) => OTHER_READS.map((read) => [save, read] as const)))(
    "%s saves nothing when %s can't be read, so the request can be sent again",
    async (save, broken) => {
      const { saves, write } = world({ broken });

      await expect(saves[save]()).rejects.toThrow(`${broken} failed`);
      expect(write).not.toHaveBeenCalled();
    }
  );

  test.each(["create", "update"] as const)(
    "%s that was saved is reported as saved whatever fails after",
    async (save) => {
      const { saves, write } = world({ breaksAfterWrite: true });

      await expect(saves[save]()).resolves.toMatchObject({
        connections: [{ id: CONNECTION_A, name: `name-${CONNECTION_A}`, app: "aws" }]
      });
      expect(write).toHaveBeenCalledTimes(1);
    }
  );

  test("an update without a target is refused when someone else swapped the job's connections meanwhile", async () => {
    const { saves, write } = world({ locked: { ...saved, targetConfig: target(CONNECTION_B) } });

    const attempt = saves.update();

    await expect(attempt).rejects.toThrow(ConflictError);
    await expect(attempt).rejects.toThrow(
      "The discovery job changed while your edit was being saved. Reload the job and try again."
    );
    expect(write).not.toHaveBeenCalled();
  });

  test("an update without a target is saved when someone else only removed a connection", async () => {
    const both = { ...saved, targetConfig: target(CONNECTION_A) };
    const { saves } = world({ locked: { ...both, targetConfig: { ...target(), connectionIds: [] } as never } });

    await expect(saves.update()).resolves.toMatchObject({ connections: [] });
  });
});

describe("the wait before another manual scan", () => {
  const acm = { connectionIds: [CONNECTION_A], regions: [AWSRegion.US_EAST_1] } as TPkiDiscoveryTargetConfig;
  const hoursAgo = (hours: number) => new Date(Date.now() - hours * 60 * 60 * 1000);

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-21T10:00:00Z"));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  test.each([
    ["an hour after a full scan", 1, 23 * 60 * 60],
    ["a second before it ends", 24 - 1 / 3600, 1],
    ["when it ends", 24, null],
    ["for a job no scan has read in full", null, null]
  ])("is the same in the job's response and for Run scan %s", async (_case, hours, seconds) => {
    const { service } = setup(PkiDiscoveryType.AwsAcm, acm, undefined, {
      lastScannedAt: hours === null ? null : hoursAgo(hours)
    });

    const { manualScanAvailableInSeconds } = await service.getDiscovery({
      discoveryId: "job-1",
      actor
    } as TGetPkiDiscoveryDTO);
    const run = service.triggerScan({ discoveryId: "job-1", actor } as TTriggerPkiDiscoveryScanDTO);

    expect(manualScanAvailableInSeconds).toBe(seconds);
    if (seconds === null) await expect(run).resolves.toMatchObject({ message: "Scan queued successfully" });
    else await expect(run).rejects.toThrow("This job completed a scan less than 24 hours ago.");
  });
});

describe("an editor who can't read the job", () => {
  const acm = (regions: AWSRegion[]) => ({ connectionIds: [CONNECTION_B], regions }) as TPkiDiscoveryTargetConfig;

  test("saves it and gets a response without its connections", async () => {
    const { update } = setup(PkiDiscoveryType.AwsAcm, acm([AWSRegion.US_EAST_1]), undefined, { canRead: false });

    expect(await update(acm([AWSRegion.US_EAST_1]))).not.toHaveProperty("connections");
  });

  test("is refused by the connection's ID, not its name, when a region is added", async () => {
    const { update } = setup(PkiDiscoveryType.AwsAcm, acm([AWSRegion.US_EAST_1]), undefined, {
      canRead: false,
      refusedConnectionId: CONNECTION_B
    });

    await expect(update(acm([AWSRegion.US_EAST_1, AWSRegion.EU_WEST_1]))).rejects.toThrow(
      `Adding a region needs permission to use every connection on the job. You can't use the AWS connection with ID ${CONNECTION_B}.`
    );
  });
});

describe("a target the API refuses", () => {
  const regions = Object.values(AWSRegion);
  const connections = (count: number) =>
    Array.from({ length: count }, (_, index) => `6f9619ff-8b86-4d01-b42d-${String(index).padStart(12, "0")}`);

  test.each([
    ["no region", { regions: [] }, "targetConfig.regions: Select at least one region"],
    [
      "a duplicate region",
      { regions: [AWSRegion.US_EAST_1, AWSRegion.US_EAST_1, AWSRegion.EU_WEST_1, AWSRegion.EU_WEST_1] },
      "targetConfig.regions: Each region can be listed once"
    ],
    [
      "unknown regions",
      { regions: ["mars-north-1", AWSRegion.US_EAST_1, "venus-south-2"] },
      "targetConfig.regions: Infisical can't scan these regions: mars-north-1, venus-south-2"
    ],
    [
      "more regions than exist",
      { regions: [...regions, "mars-north-1"] },
      `targetConfig.regions: Select at most ${regions.length} regions`
    ],
    [
      "101 connections",
      { connectionIds: connections(101) },
      "targetConfig.connectionIds: Select at most 100 AWS connections"
    ]
  ])("%s gets one sentence", async (_case, wrong, message) => {
    const target = { connectionIds: [CONNECTION_A], regions: [AWSRegion.US_EAST_1], ...wrong };
    const { update } = setup(PkiDiscoveryType.AwsAcm, {
      connectionIds: [CONNECTION_A],
      regions: [AWSRegion.US_EAST_1]
    } as TPkiDiscoveryTargetConfig);

    // The router's schema answers with an array of issues, so it has to let these through to the service.
    const routed = DiscoveryTargetConfigInputSchema.safeParse(target);
    expect(routed.success).toBe(true);
    await expect(update(routed.data as TPkiDiscoveryTargetConfig)).rejects.toThrow(
      expect.objectContaining({ message })
    );
  });
});
