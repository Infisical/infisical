import { TableName } from "@app/db/schemas";
import { setupIntegration } from "@app/domains/lib/testing/integration";

import { buildIacManagement, createIacProject } from "../../testing/build-iac-management";

describe("IaC gateway usage provider", () => {
  const h = setupIntegration();

  const setup = async () => {
    const iac = await buildIacManagement(h.db);
    const first = await createIacProject(h.db, h.factories, iac);
    const second = await createIacProject(h.db, h.factories, iac);
    const projectName = async (projectId: string) =>
      ((await h.db(TableName.Project).where({ id: projectId }).first()) as { name: string }).name;
    return { iac, first, second, projectName };
  };

  test("should list and count the projects that run on each gateway", async () => {
    // Setup
    const { iac, first, second, projectName } = await setup();

    // Action
    const onFirst = await iac.gatewayUsageProvider.findByGateway(first.scope.gatewayId);
    const counts = await iac.gatewayUsageProvider.countByGateways([
      first.scope.gatewayId,
      second.scope.gatewayId,
      "8b9d6f0e-2f4a-4c51-9a0a-3d4b7f1e2c10"
    ]);

    // Assert
    expect(onFirst).toEqual([{ id: first.projectId, name: await projectName(first.projectId) }]);
    expect(counts.get(first.scope.gatewayId)).toBe(1);
    expect(counts.get(second.scope.gatewayId)).toBe(1);
    expect(counts.get("8b9d6f0e-2f4a-4c51-9a0a-3d4b7f1e2c10")).toBeUndefined();
  });

  test("should list and count the projects that run on a pool", async () => {
    // Setup
    const { iac, first, second, projectName } = await setup();
    const [pool] = await h.db(TableName.GatewayPool).insert({ orgId: first.org.id, name: "pool" }).returning("*");
    await h
      .db(TableName.IacProjectSettings)
      .where({ projectId: first.projectId })
      .update({ gatewayId: null, gatewayPoolId: pool.id });

    // Action
    const onPool = await iac.gatewayUsageProvider.findByPool(pool.id);
    const poolCounts = await iac.gatewayUsageProvider.countByPools([pool.id]);
    const onOldGateway = await iac.gatewayUsageProvider.findByGateway(first.scope.gatewayId);

    // Assert
    expect(onPool).toEqual([{ id: first.projectId, name: await projectName(first.projectId) }]);
    expect(poolCounts.get(pool.id)).toBe(1);
    expect(onOldGateway).toEqual([]);
    expect(await iac.gatewayUsageProvider.findByGateway(second.scope.gatewayId)).toHaveLength(1);
  });

  test("should leave out a project that is waiting to be deleted", async () => {
    // Setup
    const { iac, first } = await setup();
    await h
      .db(TableName.Project)
      .where({ id: first.projectId })
      .update({ deleteAfter: new Date(Date.now() + 24 * 60 * 60 * 1000) });

    // Action
    const projects = await iac.gatewayUsageProvider.findByGateway(first.scope.gatewayId);
    const counts = await iac.gatewayUsageProvider.countByGateways([first.scope.gatewayId]);

    // Assert
    expect(projects).toEqual([]);
    expect(counts.get(first.scope.gatewayId)).toBeUndefined();
  });
});
