import { PermissionDeniedError, RuleViolationError } from "@app/domains/lib/errors";
import { AWSRegion } from "@app/domains/platform/app-connections/ce/module";
import { ConflictError } from "@app/lib/errors";

import { TDiscoveryScanState } from "./pki-discovery-config-dal";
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

const scanState = (id: string, state: Partial<TDiscoveryScanState> = {}): TDiscoveryScanState => ({
  id,
  lastScanStatus: null,
  lastScanJobId: null,
  lastScanMessage: null,
  lastScannedAt: null,
  ...state
});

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
    deletedBeforeSave = false
  }: {
    refusedConnectionId?: string;
    refusal?: () => Error;
    lastScannedAt?: Date | null;
    deletedBeforeSave?: boolean;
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
      claimScanSlot: vi.fn(async () => job),
      findScanStates: vi.fn(async () => [scanState("job-1")])
    },
    projectPermissionService: {
      getProjectPermission: vi.fn(async () => ({ assert: vi.fn() }))
    },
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
      "Adding a namespace needs permission to use every connection on the job. You can't use the Kubernetes connection 'prod-readonly'."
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

  type TJobState = { isActive?: boolean; lastScannedAt?: Date | null; lastScanStatus?: PkiDiscoveryScanStatus | null };
  const PRIMARY = "primary";
  const IN_PROGRESS = "A scan is already in progress for this discovery job.";
  const OTHER_JOB_RUNNING =
    "Another scan is already running in this project. Only one concurrent scan per project is allowed.";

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
      ...state
    });
    let primaryReads = 0;
    const queuePkiDiscoveryScan = vi.fn();
    const service = pkiDiscoveryServiceFactory({
      pkiDiscoveryConfigDAL: {
        findById: vi.fn(async (_id: string, tx?: unknown) => {
          if (tx !== PRIMARY) return row(replica);
          primaryReads += 1;
          return row(primaryReads === 1 ? primary : afterLostClaim);
        }),
        primaryNode: vi.fn(() => PRIMARY),
        claimScanSlot: vi.fn(async () =>
          claimed ? row({ ...primary, lastScanStatus: PkiDiscoveryScanStatus.Pending }) : null
        )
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

  test("names the project limit when another job in the project holds the slot", async () => {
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

    expect(discovery.connections.map(({ id }) => id)).toEqual([CONNECTION_A]);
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

  const jobs = ({
    replica = saved,
    locked = replica,
    lastScanStatus = null
  }: { replica?: TRow; locked?: TRow; lastScanStatus?: PkiDiscoveryScanStatus | null } = {}) => {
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
        findScanStates: vi.fn(async () => [scanState("job-1", { lastScanStatus })]),
        findByIdForUpdate: vi.fn(async () => locked),
        transaction: vi.fn(async (run: (tx: unknown) => Promise<unknown>) => run("tx")),
        updateById,
        primaryNode: vi.fn(() => "primary")
      },
      projectPermissionService: { getProjectPermission: vi.fn(async () => ({ assert: vi.fn() })) },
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

  test("the saved job reports its own scan and the project's from the primary", async () => {
    const { save } = jobs({ lastScanStatus: PkiDiscoveryScanStatus.Pending });

    const updated = await save({ description: "mine" });

    expect(updated).toMatchObject({ scanInFlight: true, projectScanInFlight: false });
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

describe("projectScanInFlight on the job list and the job page", () => {
  const job = (id: string) => ({
    id,
    projectId: "project-1",
    name: id,
    discoveryType: PkiDiscoveryType.AwsAcm,
    targetConfig: { connectionIds: [CONNECTION_A], regions: [AWSRegion.US_EAST_1] },
    isActive: true,
    lastScanStatus: null
  });

  const withInFlight = (inFlightIds: string[]) => {
    const findScanStates = vi.fn(async () =>
      ["job-1", "job-2"].map((id) =>
        scanState(id, { lastScanStatus: inFlightIds.includes(id) ? PkiDiscoveryScanStatus.Running : null })
      )
    );
    const service = pkiDiscoveryServiceFactory({
      pkiDiscoveryConfigDAL: {
        findByProjectId: vi.fn(async () => [job("job-1"), job("job-2")]),
        countByProjectId: vi.fn(async () => 2),
        findByIdWithInstallationCounts: vi.fn(async (id: string) => job(id)),
        findScanStates,
        primaryNode: vi.fn(() => "primary")
      },
      projectPermissionService: { getProjectPermission: vi.fn(async () => ({ assert: vi.fn() })) },
      connectionAccessService: { findByIds: vi.fn(async () => []) }
    } as unknown as Parameters<typeof pkiDiscoveryServiceFactory>[0]);
    const list = async () =>
      Object.fromEntries(
        (
          await service.listDiscoveries({ projectId: "project-1", actor } as Parameters<
            typeof service.listDiscoveries
          >[0])
        ).discoveries.map(({ id, scanInFlight, projectScanInFlight }) => [id, { scanInFlight, projectScanInFlight }])
      );
    const get = async (id: string) => {
      const { scanInFlight, projectScanInFlight } = await service.getDiscovery({
        discoveryId: id,
        actor
      } as TGetPkiDiscoveryDTO);
      return { scanInFlight, projectScanInFlight };
    };
    return { list, get, findScanStates };
  };

  test("is false on every job when no scan in the project is pending or running", async () => {
    const { list, get } = withInFlight([]);

    const idle = { scanInFlight: false, projectScanInFlight: false };
    expect(await list()).toEqual({ "job-1": idle, "job-2": idle });
    expect(await get("job-1")).toEqual(idle);
  });

  test("names the job whose own scan is in flight, and flags the project on every other job", async () => {
    const { list, get } = withInFlight(["job-2"]);
    const other = { scanInFlight: false, projectScanInFlight: true };
    const own = { scanInFlight: true, projectScanInFlight: false };

    expect(await list()).toEqual({ "job-1": other, "job-2": own });
    expect(await get("job-1")).toEqual(other);
    expect(await get("job-2")).toEqual(own);
  });

  test("is read from the primary, where a claim is decided", async () => {
    const { list, get, findScanStates } = withInFlight([]);

    await list();
    await get("job-1");

    expect(findScanStates.mock.calls).toEqual([
      ["project-1", ["job-1", "job-2"], "primary"],
      ["project-1", ["job-1"], "primary"]
    ]);
  });
});

describe("a job response while the replica is behind the primary", () => {
  const { Completed, Failed, Pending, Running } = PkiDiscoveryScanStatus;
  const job = (state: TDiscoveryScanState) => ({
    projectId: "project-1",
    name: state.id,
    discoveryType: PkiDiscoveryType.AwsAcm,
    targetConfig: { connectionIds: [CONNECTION_A], regions: [AWSRegion.US_EAST_1] },
    isActive: true,
    ...state
  });

  // Reads without a handle go to the replica; the primary handle and the transaction read the primary.
  const databases = ({
    primary,
    replica,
    counted = replica.length
  }: {
    primary: TDiscoveryScanState[];
    replica: TDiscoveryScanState[];
    counted?: number;
  }) => {
    const read = async (id: string, node?: unknown) => {
      const row = (node ? primary : replica).find((state) => state.id === id);
      return row && job(row);
    };
    const findScanStates = vi.fn(async (_projectId: string, ids: string[]) =>
      primary.filter(
        ({ id, lastScanStatus }) => ids.includes(id) || [Pending, Running].includes(lastScanStatus as never)
      )
    );
    const service = pkiDiscoveryServiceFactory({
      pkiDiscoveryConfigDAL: {
        findById: read,
        findByIdForUpdate: read,
        findByIdWithInstallationCounts: read,
        findByProjectId: async () => replica.map(job),
        countByProjectId: async () => counted,
        updateById: read,
        transaction: async (run: (tx: unknown) => Promise<unknown>) => run("tx"),
        findScanStates,
        primaryNode: () => "primary"
      },
      projectPermissionService: { getProjectPermission: async () => ({ assert: () => {} }) },
      connectionAccessService: { findByIds: async () => [] }
    } as unknown as Parameters<typeof pkiDiscoveryServiceFactory>[0]);
    return {
      findScanStates,
      list: () =>
        service.listDiscoveries({ projectId: "project-1", actor } as Parameters<typeof service.listDiscoveries>[0]),
      get: (discoveryId: string) => service.getDiscovery({ discoveryId, actor } as TGetPkiDiscoveryDTO),
      pause: (discoveryId: string) =>
        service.updateDiscovery({ discoveryId, isActive: false, actor } as TUpdatePkiDiscoveryDTO)
    };
  };

  const before = { lastScanJobId: "scan-1", lastScannedAt: new Date("2026-12-14T09:00:00Z") };
  const completed = {
    lastScanStatus: Completed,
    lastScanJobId: "scan-2",
    lastScanMessage: "One region was skipped.",
    lastScannedAt: new Date("2026-12-21T09:00:00Z")
  };
  const failed = { ...before, lastScanStatus: Failed, lastScanJobId: "scan-2", lastScanMessage: "Access denied." };

  test.each([
    ["a completed scan", "it running", completed, { ...before, lastScanStatus: Running }],
    [
      "a completed scan",
      "an earlier failure",
      completed,
      { ...before, lastScanStatus: Failed, lastScanMessage: "Old." }
    ],
    ["a failed scan", "it pending", failed, { ...before, lastScanStatus: Pending }],
    ["a failed scan", "an earlier completed scan", failed, { ...before, lastScanStatus: Completed }],
    [
      "a running scan",
      "an earlier completed scan",
      { ...before, lastScanStatus: Running },
      { lastScanStatus: Completed }
    ],
    ["no scan after a released claim", "it pending", {}, { lastScanStatus: Pending }]
  ])("reports %s when the replica still shows %s", async (_now, _then, current, stale) => {
    const primary = scanState("job-1", current);
    const { list, get, pause } = databases({ primary: [primary], replica: [scanState("job-1", stale)] });
    const expected = { ...primary, scanInFlight: primary.lastScanStatus === Running, projectScanInFlight: false };

    expect((await list()).discoveries).toEqual([expect.objectContaining(expected)]);
    expect(await get("job-1")).toMatchObject(expected);
    expect(await pause("job-1")).toMatchObject(expected);
  });

  test("a job deleted on the primary leaves the list and its page says it no longer exists", async () => {
    const { list, get, pause } = databases({
      primary: [scanState("job-1")],
      replica: [scanState("job-1"), scanState("job-deleted", { lastScanStatus: Running })]
    });
    const gone = "This discovery job no longer exists. It may have been deleted.";

    const { discoveries, totalCount } = await list();

    expect(discoveries.map(({ id }) => id)).toEqual(["job-1"]);
    expect(totalCount).toBe(1);
    await expect(get("job-deleted")).rejects.toThrow(gone);
    await expect(pause("job-deleted")).rejects.toThrow(gone);
  });

  test("the total never drops below the listed jobs when another replica already left the deleted job out", async () => {
    const { list } = databases({
      primary: [scanState("job-1")],
      replica: [scanState("job-1"), scanState("job-deleted")],
      counted: 1
    });

    expect((await list()).totalCount).toBe(1);
  });

  test("a job not on the replica yet opens and saves, and its scan is reported on the listed jobs", async () => {
    const { list, get, pause } = databases({
      primary: [scanState("job-1"), scanState("job-new", { lastScanStatus: Pending })],
      replica: [scanState("job-1")]
    });

    expect((await list()).discoveries).toEqual([
      expect.objectContaining({ id: "job-1", scanInFlight: false, projectScanInFlight: true })
    ]);
    expect(await get("job-new")).toMatchObject({ lastScanStatus: Pending, scanInFlight: true });
    expect(await pause("job-new")).toMatchObject({ lastScanStatus: Pending, scanInFlight: true });
  });

  test("the list reads the primary once however many jobs it has, and not at all when it has none", async () => {
    const states = ["job-1", "job-2", "job-3"].map((id) => scanState(id));
    const full = databases({ primary: states, replica: states });
    const empty = databases({ primary: [], replica: [] });

    await full.list();

    expect(full.findScanStates).toHaveBeenCalledTimes(1);
    expect(await empty.list()).toEqual({ discoveries: [], totalCount: 0 });
    expect(empty.findScanStates).not.toHaveBeenCalled();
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

describe("a job just created", () => {
  test("returns its version and scan flags, so an API caller can send a checked update without reading it first", async () => {
    const created = {
      id: "job-new",
      projectId: "project-1",
      name: "acm",
      description: null,
      discoveryType: PkiDiscoveryType.AwsAcm,
      targetConfig: { connectionIds: [CONNECTION_A], regions: [AWSRegion.US_EAST_1] },
      isAutoScanEnabled: false,
      scanIntervalDays: null,
      gatewayId: null,
      gatewayPoolId: null,
      isActive: true,
      lastScanStatus: null
    };
    const findScanStates = vi.fn(async () => [
      scanState("job-new"),
      scanState("job-other", { lastScanStatus: PkiDiscoveryScanStatus.Running })
    ]);
    const service = pkiDiscoveryServiceFactory({
      pkiDiscoveryConfigDAL: {
        create: vi.fn(async () => created),
        transaction: vi.fn(async (run: (tx: unknown) => Promise<unknown>) => run("tx")),
        findByIdWithInstallationCounts: vi.fn(async () => created),
        findScanStates,
        primaryNode: vi.fn(() => "primary")
      },
      projectPermissionService: { getProjectPermission: vi.fn(async () => ({ assert: vi.fn() })) },
      licenseService: { getPlan: vi.fn(async () => ({ has: () => true })) },
      connectionAccessService: {
        connectForProject: vi.fn(async (_app: unknown, { connectionId }: { connectionId: string }) => ({
          id: connectionId,
          name: connectionId
        })),
        findByIds: vi.fn(async () => [])
      }
    } as unknown as Parameters<typeof pkiDiscoveryServiceFactory>[0]);

    const job = await service.createDiscovery({
      projectId: "project-1",
      name: "acm",
      discoveryType: PkiDiscoveryType.AwsAcm,
      targetConfig: created.targetConfig as TPkiDiscoveryTargetConfig,
      actor
    } as Parameters<typeof service.createDiscovery>[0]);
    const read = await service.getDiscovery({ discoveryId: "job-new", actor } as TGetPkiDiscoveryDTO);

    expect(job.editVersion).toEqual(expect.any(String));
    expect(job.editVersion).toEqual(read.editVersion);
    expect(job).toMatchObject({ scanInFlight: false, projectScanInFlight: true });
    // In the insert's transaction, so nobody can delete the job before its scan state is read.
    expect(findScanStates.mock.calls[0]).toEqual(["project-1", ["job-new"], "tx"]);
  });
});
