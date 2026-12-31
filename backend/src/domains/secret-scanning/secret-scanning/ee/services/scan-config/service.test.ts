import { ProjectMembershipRole } from "@app/db/schemas";
import { PermissionDeniedError, RuleViolationError } from "@app/domains/lib/errors";

import { buildSecretScanning } from "../../testing/build-secret-scanning";
import { ScanConfigService } from "./service";

const setup = () => {
  const bench = buildSecretScanning();
  const service = new ScanConfigService(
    bench.scanConfigStore,
    bench.scannerClient,
    bench.permissionService,
    bench.licenseService
  );
  return { ...bench, service, projectId: bench.project.projectId };
};

const PLAN_REFUSAL =
  "Failed to access Secret Scanning Configuration due to plan restriction. Upgrade plan to enable Secret Scanning.";

describe("ScanConfigService.getConfig", () => {
  test("should return the scanner's own configuration for a project that saved none", async () => {
    // Setup
    const { service, projectId, user } = setup();

    // Action
    const config = await service.getConfig({ actor: await user({ role: ProjectMembershipRole.Viewer }), projectId });

    // Assert
    expect(config).toEqual({ projectId, content: null, updatedAt: null });
  });

  test("should return what the project saved", async () => {
    // Setup
    const { service, projectId, admin } = setup();
    const actor = await admin();
    const saved = await service.saveConfig({ actor, projectId, content: "title = 'mine'" });

    // Assert
    await expect(service.getConfig({ actor, projectId })).resolves.toEqual(saved);
  });

  test("should refuse without the plan or a role in the project", async () => {
    // Setup
    const { service, projectId, project, user, admin, licenseService } = setup();

    // Assert
    await expect(service.getConfig({ actor: await user(), projectId })).rejects.toThrow();
    licenseService.setPlan(project.orgId, { secretScanning: false });
    await expect(service.getConfig({ actor: await admin(), projectId })).rejects.toThrow(
      new RuleViolationError({ message: PLAN_REFUSAL })
    );
  });
});

describe("ScanConfigService.saveConfig", () => {
  test("should replace the project's configuration", async () => {
    // Setup
    const { service, projectId, admin, state } = setup();
    const actor = await admin();
    const first = await service.saveConfig({ actor, projectId, content: "title = 'one'" });

    // Action
    const second = await service.saveConfig({ actor, projectId, content: null });

    // Assert
    expect(second).toMatchObject({ id: first.id, projectId, content: null });
    expect([...state.scanConfigs.values()]).toEqual([expect.objectContaining({ id: first.id, content: null })]);
  });

  test("should keep the saved configuration when the scanner can't parse the new one", async () => {
    // Setup
    const { service, projectId, admin, scannerClient } = setup();
    const actor = await admin();
    await service.saveConfig({ actor, projectId, content: "title = 'one'" });
    scannerClient.invalidConfigs.push("title = ");

    // Action
    const result = service.saveConfig({ actor, projectId, content: "title = " });

    // Assert
    await expect(result).rejects.toThrow(
      new RuleViolationError({ message: "Unable to parse configuration: Check syntax and formatting." })
    );
    expect(await service.getConfig({ actor, projectId })).toMatchObject({ content: "title = 'one'" });
  });

  test("should save an empty configuration without parsing it", async () => {
    // Setup
    const { service, projectId, admin, scannerClient } = setup();
    scannerClient.invalidConfigs.push("");

    // Assert
    await expect(service.saveConfig({ actor: await admin(), projectId, content: "" })).resolves.toMatchObject({
      content: ""
    });
  });

  test("should refuse a member, and an org without the plan", async () => {
    // Setup
    const { service, projectId, project, user, admin, licenseService, state } = setup();

    // Assert
    await expect(
      service.saveConfig({ actor: await user({ role: ProjectMembershipRole.Member }), projectId, content: "x" })
    ).rejects.toBeInstanceOf(PermissionDeniedError);
    licenseService.setPlan(project.orgId, { secretScanning: false });
    await expect(service.saveConfig({ actor: await admin(), projectId, content: "x" })).rejects.toThrow(PLAN_REFUSAL);
    expect(state.scanConfigs.size).toBe(0);
  });
});
