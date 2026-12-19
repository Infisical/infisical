import { AWSRegion } from "@app/domains/platform/app-connections/ce/module";

import { pkiDiscoveryServiceFactory } from "./pki-discovery-service";
import { PkiDiscoveryType, TPkiDiscoveryTargetConfig, TUpdatePkiDiscoveryDTO } from "./pki-discovery-types";

const CONNECTION_A = "6f9619ff-8b86-4d01-b42d-00c04fc964ff";
const CONNECTION_B = "7a9619ff-8b86-4d01-b42d-00c04fc964ff";
const actor = { org: { id: "org-1" } } as unknown as TUpdatePkiDiscoveryDTO["actor"];

const setup = (discoveryType: PkiDiscoveryType, targetConfig: TPkiDiscoveryTargetConfig) => {
  const connectForProject = vi.fn(async (_app: unknown, { connectionId }: { connectionId: string }) => ({
    id: connectionId,
    name: connectionId,
    gatewayId: "gateway-1",
    gatewayPoolId: null
  }));
  const service = pkiDiscoveryServiceFactory({
    pkiDiscoveryConfigDAL: {
      findById: vi.fn(async () => ({ id: "job-1", projectId: "project-1", discoveryType, targetConfig })),
      updateById: vi.fn(async (_id: string, update: unknown) => update)
    },
    projectPermissionService: {
      getProjectPermission: vi.fn(async () => ({ assert: vi.fn() }))
    },
    connectionAccessService: { connectForProject, findByIds: vi.fn() }
  } as unknown as Parameters<typeof pkiDiscoveryServiceFactory>[0]);

  const update = (next: TPkiDiscoveryTargetConfig) =>
    service.updateDiscovery({ discoveryId: "job-1", targetConfig: next, actor } as TUpdatePkiDiscoveryDTO);
  const checkedConnections = () => connectForProject.mock.calls.map(([, { connectionId }]) => connectionId).sort();
  return { update, checkedConnections };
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
