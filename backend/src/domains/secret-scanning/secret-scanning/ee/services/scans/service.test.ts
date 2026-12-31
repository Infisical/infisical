import { randomUUID } from "node:crypto";

import { packRules } from "@casl/ability/extra";

import { AccessScope, ProjectMembershipRole } from "@app/db/schemas";
import { PermissionDeniedError } from "@app/domains/lib/errors";
import { identityPrincipal } from "@app/domains/platform/organizations/ce/testing/actor-context-fixture";
import {
  ProjectPermissionSecretScanningDataSourceActions,
  ProjectPermissionSub
} from "@app/domains/platform/projects/ce/module";

import { SecretScanningDataSource, SecretScanningScanTrigger } from "../../models/secret-scanning-enums";
import { buildSecretScanning } from "../../testing/build-secret-scanning";
import type { TDataSourceRef } from "../helpers/data-source-access";
import { ScansService } from "./service";

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const setup = async (overrides: { isDisconnected?: boolean; name?: string } = {}) => {
  const bench = buildSecretScanning();
  const { seed, project, state, queue } = bench;
  const service = new ScansService(
    bench.scanStore,
    bench.resourceStore,
    bench.dataSourceAccess,
    bench.connectionAccessService,
    bench.scanScheduler
  );
  const dataSource = await seed.dataSource({ project, ...overrides });
  const resource = await seed.resource({ dataSourceId: dataSource.id });
  const refFor = async (role: string) => ({
    actor: await bench.user({ role }),
    type: SecretScanningDataSource.GitHub,
    dataSourceId: dataSource.id
  });
  // A member of the project who may do only these things with its data sources.
  const userWho = async (...actions: ProjectPermissionSecretScanningDataSourceActions[]) => {
    const actor = await bench.user({ role: ProjectMembershipRole.NoAccess });
    await bench.accessControl.seed.privilege({
      actor: { userId: actor.principal.id },
      orgId: project.orgId,
      projectId: project.projectId,
      permissions: packRules([{ action: actions, subject: ProjectPermissionSub.SecretScanningDataSources }])
    });
    return actor;
  };
  const expectNothingQueued = () => {
    expect(state.scans.size).toBe(0);
    expect(queue.jobs).toEqual([]);
  };

  return { ...bench, service, dataSource, resource, refFor, userWho, expectNothingQueued };
};

describe("ScansService permissions", () => {
  test.each<{
    method: string;
    action: ProjectPermissionSecretScanningDataSourceActions;
    call: (service: ScansService, ref: TDataSourceRef) => Promise<unknown>;
  }>([
    {
      method: "listScans",
      action: ProjectPermissionSecretScanningDataSourceActions.ReadScans,
      call: (service, ref) => service.listScans(ref)
    },
    {
      method: "listScansWithDetails",
      action: ProjectPermissionSecretScanningDataSourceActions.ReadScans,
      call: (service, ref) => service.listScansWithDetails(ref)
    },
    {
      method: "triggerScan",
      action: ProjectPermissionSecretScanningDataSourceActions.TriggerScans,
      call: (service, ref) => service.triggerScan(ref)
    }
  ])("should let a member $method with $action and no other permission", async ({ action, call }) => {
    // Setup
    const { service, userWho, refFor } = await setup();
    const ref = await refFor(ProjectMembershipRole.NoAccess);
    const others = Object.values(ProjectPermissionSecretScanningDataSourceActions).filter((other) => other !== action);

    // Assert
    await expect(call(service, { ...ref, actor: await userWho(...others) })).rejects.toBeInstanceOf(
      PermissionDeniedError
    );
    await expect(call(service, { ...ref, actor: await userWho(action) })).resolves.toBeDefined();
  });
});

describe("ScansService.listScans", () => {
  test("should list the data source's scans, with and without their counts", async () => {
    // Setup
    const { service, seed, resource, project, refFor } = await setup();
    const scan = await seed.scan({ resourceId: resource.id });
    await seed.locatedFinding(scan);
    await seed.scan();
    const ref = await refFor(ProjectMembershipRole.Viewer);

    // Action
    const listed = await service.listScans(ref);
    const detailed = await service.listScansWithDetails(ref);

    // Assert
    expect(listed).toEqual({ scans: [scan], projectId: project.projectId });
    expect(detailed).toEqual({
      scans: [{ ...scan, unresolvedFindings: 1, resolvedFindings: 0, resourceName: resource.name }],
      projectId: project.projectId
    });
  });

  test("should name what the plan refuses", async () => {
    // Setup
    const { service, project, licenseService, refFor } = await setup();
    const ref = await refFor(ProjectMembershipRole.Admin);
    licenseService.setPlan(project.orgId, { secretScanning: false });

    // Assert
    await expect(service.listScans(ref)).rejects.toThrow("Failed to access Secret Scanning Resources due to plan");
    await expect(service.listScansWithDetails(ref)).rejects.toThrow(
      "Failed to access Secret Scanning Scans due to plan"
    );
    await expect(service.triggerScan(ref)).rejects.toThrow(
      "Failed to trigger scan for Secret Scanning Data Source due to plan"
    );
  });
});

describe("ScansService.triggerScan", () => {
  test("should queue a scan of every resource for the user who asked", async () => {
    // Setup
    const { service, seed, dataSource, resource, state, queue, refFor } = await setup();
    const other = await seed.resource({ dataSourceId: dataSource.id });
    const ref = await refFor(ProjectMembershipRole.Member);

    // Action
    const view = await service.triggerScan(ref);

    // Assert
    expect(view).toMatchObject({ id: dataSource.id, connection: { id: dataSource.connectionId } });
    expect(view).not.toHaveProperty("encryptedCredentials");
    const scans = [...state.scans.values()];
    expect(scans.map(({ resourceId }) => resourceId).sort()).toEqual([resource.id, other.id].sort());
    expect(scans).toEqual(
      Array(2).fill(
        expect.objectContaining({
          trigger: SecretScanningScanTrigger.Manual,
          triggeredByUserId: ref.actor.principal.id
        })
      )
    );
    expect(queue.jobs).toHaveLength(2);
  });

  test("should scan one resource, and record no user when a machine identity asked", async () => {
    // Setup
    const { service, seed, dataSource, state, accessControl, project, refFor } = await setup();
    const { id: resourceId } = await seed.resource({ dataSourceId: dataSource.id });
    const ref = await refFor(ProjectMembershipRole.Admin);
    const identityId = randomUUID();
    await accessControl.seed.membership({
      scope: AccessScope.Project,
      orgId: project.orgId,
      projectId: project.projectId,
      actor: { identityId },
      roles: [{ role: ProjectMembershipRole.Admin }]
    });

    // Action
    await service.triggerScan({
      ...ref,
      actor: { ...ref.actor, principal: identityPrincipal({ id: identityId }) },
      resourceId
    });

    // Assert
    expect([...state.scans.values()]).toEqual([expect.objectContaining({ resourceId, triggeredByUserId: null })]);
  });

  test("should not find a resource of another data source", async () => {
    // Setup
    const { service, seed, dataSource, refFor, expectNothingQueued } = await setup();
    const { id: resourceId } = await seed.resource();

    // Action
    const result = service.triggerScan({ ...(await refFor(ProjectMembershipRole.Admin)), resourceId });

    // Assert
    await expect(result).rejects.toThrow(
      `Could not find Secret Scanning Resource with ID "${resourceId}" for Data Source with ID "${dataSource.id}"`
    );
    expectNothingQueued();
  });

  test("should refuse a disconnected data source", async () => {
    // Setup
    const { service, refFor, expectNothingQueued } = await setup({ isDisconnected: true, name: "acme" });

    // Assert
    await expect(service.triggerScan(await refFor(ProjectMembershipRole.Admin))).rejects.toThrow(
      `Data Source "acme" is disconnected from GitHub, so it can't be scanned. Delete it and connect GitHub again.`
    );
    expectNothingQueued();
  });

  test("should refuse a viewer, and queue nothing once the connection is gone", async () => {
    // Setup
    const { service, refFor, connectionAccessService, expectNothingQueued } = await setup();

    // Assert
    await expect(service.triggerScan(await refFor(ProjectMembershipRole.Viewer))).rejects.toBeInstanceOf(
      PermissionDeniedError
    );
    connectionAccessService.connections.clear();
    await expect(service.triggerScan(await refFor(ProjectMembershipRole.Admin))).rejects.toThrow(
      "Could not find GitHub Data Source"
    );
    expectNothingQueued();
  });
});
