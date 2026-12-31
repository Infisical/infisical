import { randomUUID } from "node:crypto";

import { AccessScope, ProjectMembershipRole } from "@app/db/schemas";
import { EntityNotFoundError } from "@app/domains/lib/errors";
import { identityPrincipal } from "@app/domains/platform/organizations/ce/testing/actor-context-fixture";
import { OrderByDirection } from "@app/lib/types";

import { SecretScanningFindingOrderBy, SecretScanningFindingStatus } from "../../models/secret-scanning-enums";
import { buildSecretScanning } from "../../testing/build-secret-scanning";
import type { TSecretScanningStores, TSecretScanningTransactionRunner } from "../dependencies";
import { FindingsService } from "./service";

const PLAN_REFUSAL =
  "Failed to update Secret Scanning Findings due to plan restriction. Upgrade plan to enable Secret Scanning.";

const FIRST_PAGE = {
  orderBy: SecretScanningFindingOrderBy.LastDetectedAt,
  orderDirection: OrderByDirection.DESC,
  offset: 0,
  limit: 25
};

const setup = async () => {
  const bench = buildSecretScanning();
  const { project, seed, state } = bench;
  const buildService = (transactionRunner: TSecretScanningTransactionRunner = bench.transactionRunner) =>
    new FindingsService(bench.findingStore, transactionRunner, bench.permissionService, bench.licenseService);

  const dataSource = await seed.dataSource({ project });
  const resource = await seed.resource({ dataSourceId: dataSource.id });
  const scan = await seed.scan({ resourceId: resource.id });
  const finding = await seed.locatedFinding(scan);

  // Runs `change` once the finding was read and authorized, as the update's transaction starts.
  const serviceWith = (change: (stores: TSecretScanningStores) => void) =>
    buildService({
      run: (work) =>
        bench.transactionRunner.run((context) => {
          change(context.stores);
          return work(context);
        }),
      within: (tx) => bench.transactionRunner.within(tx)
    });

  const identity = async (role: string) => {
    const id = randomUUID();
    await bench.accessControl.seed.membership({
      scope: AccessScope.Project,
      orgId: project.orgId,
      projectId: project.projectId,
      actor: { identityId: id },
      roles: [{ role }]
    });
    return { ...(await bench.user()), principal: identityPrincipal({ id }) };
  };

  return {
    ...bench,
    service: buildService(),
    serviceWith,
    identity,
    dataSource,
    resource,
    scan,
    finding,
    storedFinding: () => state.findings.get(finding.id)
  };
};

describe("FindingsService reads", () => {
  test("should count only the project's unresolved findings", async () => {
    // Setup
    const { service, seed, scan, project, addProject, admin } = await setup();
    await seed.locatedFinding(scan, { status: SecretScanningFindingStatus.Resolved });
    const elsewhere = await seed.dataSource({ project: addProject(project.orgId) });
    const { id: resourceId } = await seed.resource({ dataSourceId: elsewhere.id });
    await seed.locatedFinding(await seed.scan({ resourceId }));

    // Assert
    await expect(service.countUnresolvedFindings({ actor: await admin(), projectId: project.projectId })).resolves.toBe(
      1
    );
  });

  test("should list the project's findings that match the filter", async () => {
    // Setup
    const { service, seed, scan, project, resource, admin } = await setup();
    const ignored = await seed.locatedFinding(scan, { status: SecretScanningFindingStatus.Ignore });

    // Action
    const { findings, totalCount } = await service.listFindings({
      actor: await admin(),
      projectId: project.projectId,
      filter: { ...FIRST_PAGE, status: SecretScanningFindingStatus.Ignore }
    });

    // Assert
    expect(totalCount).toBe(1);
    expect(findings).toMatchObject([
      { id: ignored.id, resourceName: resource.name, resources: [{ id: resource.id, locationCount: 1 }] }
    ]);
  });

  test("should list one page of a finding's places, narrowed to a resource", async () => {
    // Setup
    const { service, seed, dataSource, finding, admin } = await setup();
    const other = await seed.resource({ dataSourceId: dataSource.id });
    const otherScan = await seed.scan({ resourceId: other.id });
    await seed.location(otherScan, finding.id, { createdAt: new Date("2026-01-01") });
    const newest = await seed.location(otherScan, finding.id, { createdAt: new Date("2026-01-02") });

    // Action
    const result = await service.listFindingLocations({
      actor: await admin(),
      findingId: finding.id,
      resourceId: other.id,
      offset: 0,
      limit: 1
    });

    // Assert
    expect(result.totalCount).toBe(2);
    expect(result.locations).toMatchObject([{ id: newest.id, resourceName: other.name }]);
    expect(result.finding).toMatchObject({ id: finding.id, locationCount: 3 });
  });

  test("should still show findings to an org whose plan no longer has Secret Scanning", async () => {
    // Setup
    const { service, licenseService, project, finding, admin } = await setup();
    licenseService.setPlan(project.orgId, { secretScanning: false });
    const actor = await admin();
    const { projectId } = project;

    // Assert
    await expect(service.countUnresolvedFindings({ actor, projectId })).resolves.toBe(1);
    await expect(service.listFindings({ actor, projectId, filter: FIRST_PAGE })).resolves.toMatchObject({
      totalCount: 1
    });
    await expect(
      service.listFindingLocations({ actor, findingId: finding.id, offset: 0, limit: 25 })
    ).resolves.toMatchObject({ totalCount: 1 });
  });

  test("should refuse someone who isn't a member of the project", async () => {
    // Setup
    const { service, project, finding, user } = await setup();
    const actor = await user();
    const { projectId } = project;

    // Assert
    await expect(service.countUnresolvedFindings({ actor, projectId })).rejects.toThrow();
    await expect(service.listFindings({ actor, projectId, filter: FIRST_PAGE })).rejects.toThrow();
    await expect(
      service.listFindingLocations({ actor, findingId: finding.id, offset: 0, limit: 25 })
    ).rejects.toThrow();
  });

  test("should answer not found for the places of a finding that doesn't exist", async () => {
    // Setup
    const { service, admin } = await setup();
    const findingId = randomUUID();

    // Action
    const result = service.listFindingLocations({ actor: await admin(), findingId, offset: 0, limit: 25 });

    // Assert
    await expect(result).rejects.toThrow(EntityNotFoundError);
    await expect(result).rejects.toThrow(`Could not find Secret Scanning Finding with ID "${findingId}"`);
  });
});

describe("FindingsService.updateFinding", () => {
  test("should save who resolved the finding and when, and return what it was before", async () => {
    // Setup
    const { service, finding, project, resource, admin, storedFinding } = await setup();
    const actor = await admin();

    // Action
    const result = await service.updateFinding({
      actor,
      findingId: finding.id,
      status: SecretScanningFindingStatus.Resolved,
      triageComment: "Rotated"
    });

    // Assert
    const saved = {
      status: SecretScanningFindingStatus.Resolved,
      triageComment: "Rotated",
      triagedByUserId: (actor.principal as { id: string }).id,
      triagedAt: expect.any(Date) as Date,
      resolvedAt: expect.any(Date) as Date
    };
    expect(storedFinding()).toMatchObject(saved);
    expect(result).toMatchObject({
      finding: { ...saved, id: finding.id, resourceName: resource.name },
      projectId: project.projectId,
      previousStatus: SecretScanningFindingStatus.Unresolved
    });
  });

  test("should name no user when a machine identity triages", async () => {
    // Setup
    const { service, finding, identity, storedFinding } = await setup();

    // Action
    await service.updateFinding({
      actor: await identity(ProjectMembershipRole.Admin),
      findingId: finding.id,
      status: SecretScanningFindingStatus.Ignore
    });

    // Assert
    expect(storedFinding()).toMatchObject({
      status: SecretScanningFindingStatus.Ignore,
      triagedByUserId: null,
      triagedAt: expect.any(Date) as Date
    });
  });

  test("should report no previous status when only the comment changes", async () => {
    // Setup
    const { service, finding, admin, storedFinding } = await setup();

    // Action
    const { previousStatus } = await service.updateFinding({
      actor: await admin(),
      findingId: finding.id,
      status: SecretScanningFindingStatus.Unresolved,
      triageComment: "Looking into it"
    });

    // Assert
    expect(previousStatus).toBeUndefined();
    expect(storedFinding()).toMatchObject({
      status: SecretScanningFindingStatus.Unresolved,
      triageComment: "Looking into it"
    });
  });

  test("should refuse an org whose plan lacks Secret Scanning before it looks for the finding", async () => {
    // Setup
    const { service, licenseService, project, admin } = await setup();
    licenseService.setPlan(project.orgId, { secretScanning: false });

    // Assert
    await expect(
      service.updateFinding({
        actor: await admin(),
        findingId: randomUUID(),
        status: SecretScanningFindingStatus.Resolved
      })
    ).rejects.toThrow(PLAN_REFUSAL);
  });

  test("should refuse a member who can only read findings", async () => {
    // Setup
    const { service, finding, project, user, storedFinding } = await setup();
    const actor = await user({ role: ProjectMembershipRole.Viewer });

    // Action
    const result = service.updateFinding({
      actor,
      findingId: finding.id,
      status: SecretScanningFindingStatus.Resolved
    });

    // Assert
    await expect(result).rejects.toThrow();
    expect(storedFinding()).toEqual(finding);
    await expect(service.countUnresolvedFindings({ actor, projectId: project.projectId })).resolves.toBe(1);
  });

  test("should update the finding a scan merged this one into while the request was in flight", async () => {
    // Setup
    const { serviceWith, seed, scan, finding, admin, state } = await setup();
    const winner = await seed.locatedFinding(scan);
    const service = serviceWith(() => {
      const [location] = state.locationsOf(finding.id);
      state.locations.delete(location.id);
      state.locations.set(finding.id, { ...location, id: finding.id, findingId: winner.id });
      state.findings.delete(finding.id);
    });

    // Action
    const result = await service.updateFinding({
      actor: await admin(),
      findingId: finding.id,
      status: SecretScanningFindingStatus.FalsePositive
    });

    // Assert
    expect(result.finding).toMatchObject({ id: winner.id, status: SecretScanningFindingStatus.FalsePositive });
    expect(state.findings.get(winner.id)?.status).toBe(SecretScanningFindingStatus.FalsePositive);
  });

  test("should answer not found when the finding is deleted while the request is in flight", async () => {
    // Setup
    const { serviceWith, finding, admin, state } = await setup();
    const service = serviceWith(() => state.deleteFinding(finding.id));

    // Assert
    await expect(
      service.updateFinding({
        actor: await admin(),
        findingId: finding.id,
        status: SecretScanningFindingStatus.Resolved
      })
    ).rejects.toThrow(`Could not find Secret Scanning Finding with ID "${finding.id}"`);
  });

  test("should save nothing when the saved finding can't be read back", async () => {
    // Setup
    const { serviceWith, finding, admin, storedFinding } = await setup();
    const service = serviceWith(({ findingStore }) => {
      vi.spyOn(findingStore, "findByIdWithDetails").mockRejectedValue(new Error("connection lost"));
    });

    // Assert
    await expect(
      service.updateFinding({
        actor: await admin(),
        findingId: finding.id,
        status: SecretScanningFindingStatus.Resolved
      })
    ).rejects.toThrow("connection lost");
    expect(storedFinding()).toEqual(finding);
  });
});
