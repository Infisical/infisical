import { ProjectMembershipRole, ProjectType, TableName } from "@app/db/schemas";
import { setupIntegration } from "@app/domains/lib/testing/integration";

import { IacRunKind } from "../../models/iac-run";
import { buildIacManagement, createIacProject } from "../../testing/build-iac-management";

describe("IaC project settings", () => {
  const h = setupIntegration();

  const setup = async () => {
    const iac = await buildIacManagement(h.db);
    const { admin } = await createIacProject(h.db, h.factories, iac);
    const { project } = await h.factories.project({
      orgId: admin.org.id,
      type: ProjectType.IacManagement,
      environments: []
    });
    await h.factories.projectMembership({
      orgId: admin.org.id,
      projectId: project.id,
      userId: admin.principal.id,
      role: ProjectMembershipRole.Admin
    });
    const storedSettings = () => h.db(TableName.IacProjectSettings).where({ projectId: project.id }).first();
    return { iac, admin, projectId: project.id, storedSettings };
  };

  test("should read a project that never saved settings as the defaults without storing a row", async () => {
    const { iac, admin, projectId, storedSettings } = await setup();

    const settings = await iac.iacProjectSettingsService.getProjectSettings({ actor: admin, projectId });

    expect(settings.hasExecutor).toBe(false);
    expect(settings.lock).toBeNull();
    expect(await storedSettings()).toBeUndefined();
  });

  test("should store the settings on the first lock of a project that never saved them", async () => {
    const { iac, admin, projectId, storedSettings } = await setup();

    await iac.iacProjectSettingsService.lock({ actor: admin, projectId, reason: "maintenance" });

    expect(await storedSettings()).toBeDefined();
    const settings = await iac.iacProjectSettingsService.getProjectSettings({ actor: admin, projectId });
    expect(settings.lock).toMatchObject({ kind: "user", reason: "maintenance" });
  });

  test("should ask for an executor when a run starts on a project that never saved settings", async () => {
    const { iac, admin, projectId } = await setup();

    await expect(
      iac.iacRunService.startRun({
        actor: admin,
        projectId,
        kind: IacRunKind.PlanAndApply,
        message: "run",
        branch: "main",
        commitSha: "a".repeat(40)
      })
    ).rejects.toThrow("Choose a gateway or gateway pool");
  });
});
