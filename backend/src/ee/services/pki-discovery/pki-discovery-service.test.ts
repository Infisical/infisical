import { AWSRegion } from "@app/domains/platform/app-connections/ce/module";

import { pkiDiscoveryServiceFactory } from "./pki-discovery-service";
import {
  PkiDiscoveryType,
  TGetPkiDiscoveryDTO,
  TPkiDiscoveryTargetConfig,
  TUpdatePkiDiscoveryDTO
} from "./pki-discovery-types";

const CONNECTION_A = "6f9619ff-8b86-4d01-b42d-00c04fc964ff";
const CONNECTION_B = "7a9619ff-8b86-4d01-b42d-00c04fc964ff";
const actor = { org: { id: "org-1" } } as unknown as TUpdatePkiDiscoveryDTO["actor"];

const setup = (
  discoveryType: PkiDiscoveryType,
  targetConfig: TPkiDiscoveryTargetConfig,
  lockedTargetConfig: TPkiDiscoveryTargetConfig = targetConfig
) => {
  const connectForProject = vi.fn(async (_app: unknown, { connectionId }: { connectionId: string }) => ({
    id: connectionId,
    name: connectionId,
    gatewayId: "gateway-1",
    gatewayPoolId: null
  }));
  const updateById = vi.fn(async (_id: string, update: unknown) => update);
  const job = { id: "job-1", projectId: "project-1", discoveryType, targetConfig };
  const service = pkiDiscoveryServiceFactory({
    pkiDiscoveryConfigDAL: {
      findById: vi.fn(async () => job),
      findByIdWithInstallationCounts: vi.fn(async () => job),
      findByIdForUpdate: vi.fn(async () => ({
        id: "job-1",
        projectId: "project-1",
        discoveryType,
        targetConfig: lockedTargetConfig
      })),
      transaction: vi.fn(async (run: (tx: unknown) => Promise<unknown>) => run("tx")),
      updateById
    },
    projectPermissionService: {
      getProjectPermission: vi.fn(async () => ({ assert: vi.fn() }))
    },
    connectionAccessService: {
      connectForProject,
      // Postgres returns uuids lower case whatever case the query used.
      findByIds: vi.fn(async (ids: string[]) => ids.map((id) => ({ id: id.toLowerCase(), name: id, app: "aws" })))
    }
  } as unknown as Parameters<typeof pkiDiscoveryServiceFactory>[0]);

  const update = (next: TPkiDiscoveryTargetConfig) =>
    service.updateDiscovery({ discoveryId: "job-1", targetConfig: next, actor } as TUpdatePkiDiscoveryDTO);
  const checkedConnections = () => connectForProject.mock.calls.map(([, { connectionId }]) => connectionId).sort();
  return { service, update, checkedConnections, updateById };
};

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

    await expect(update(acm([AWSRegion.US_EAST_1, AWSRegion.EU_WEST_1]))).rejects.toThrow(
      "The discovery job changed while your edit was being saved. Reload the job and try again."
    );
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
