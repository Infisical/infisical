import { ProjectMembershipRole, TableName } from "@app/db/schemas";
import { EntityNotFoundError, PermissionDeniedError } from "@app/domains/lib/errors";
import { setupIntegration } from "@app/domains/lib/testing/integration";

import { IacRunKind } from "../../models/iac-run";
import { IacRunJobType } from "../../models/iac-run-job";
import { buildIacManagement, createIacProject } from "../../testing/build-iac-management";

describe("IaC cloud credentials", () => {
  const h = setupIntegration();

  const setup = async () => {
    const iac = await buildIacManagement(h.db);
    const project = await createIacProject(h.db, h.factories, iac);
    const { projectId, stackId, admin, scope, org } = project;
    const connection = async (name: string) => {
      const [row] = await h
        .db(TableName.AppConnection)
        .insert({
          name: `${name}-${projectId}`,
          app: "aws",
          method: "assume-role",
          encryptedCredentials: Buffer.from("x"),
          orgId: org.id
        })
        .returning("id");
      return row.id;
    };
    const applyConnectionId = await connection("apply");
    const save = (target: string | null, overrides: Partial<{ region: string; planAppConnectionId: string }> = {}) =>
      iac.iacCloudCredentialService.saveCredential({
        actor: admin,
        projectId,
        stackId: target,
        appConnectionId: applyConnectionId,
        planAppConnectionId: null,
        region: "us-east-1",
        sessionDurationSeconds: 3600,
        ...overrides
      });
    const claim = async () => {
      await iac.iacRunService.startRun({
        actor: admin,
        projectId,
        stackId,
        kind: IacRunKind.PlanAndApply,
        message: "run",
        branch: "main",
        commitSha: "a".repeat(40)
      });
      const claimed = await iac.iacExecutorService.claimJob(scope);
      if (!claimed) throw new Error("expected a job to claim");
      return claimed;
    };
    return { iac, ...project, connection, applyConnectionId, save, claim };
  };

  test("should hand a job nothing when neither its stack nor its project has credentials", async () => {
    const { iac, claim } = await setup();

    const { token } = await claim();

    expect(await iac.iacExecutorService.getCloudCredential(token)).toBeNull();
  });

  test("should hand a job its project's credentials, and its stack's own once set", async () => {
    const { iac, save, claim, stackId, applyConnectionId } = await setup();
    await save(null);

    const { token, spec } = await claim();
    const inherited = await iac.iacExecutorService.getCloudCredential(token);
    await save(stackId, { region: "eu-west-1" });
    const overridden = await iac.iacExecutorService.getCloudCredential(token);

    expect(inherited).toMatchObject({
      region: "us-east-1",
      appConnectionId: applyConnectionId,
      runId: spec.runId,
      jobType: IacRunJobType.Plan
    });
    expect(overridden?.region).toBe("eu-west-1");
  });

  test("should hand a plan job the plan connection", async () => {
    const { iac, save, claim, connection } = await setup();
    const planConnectionId = await connection("plan");
    await save(null, { planAppConnectionId: planConnectionId });

    const { token } = await claim();

    expect((await iac.iacExecutorService.getCloudCredential(token))?.appConnectionId).toBe(planConnectionId);
  });

  test("should replace a scope's credentials on a second save, not add another", async () => {
    const { iac, save, admin, projectId } = await setup();
    const first = await save(null);

    const second = await save(null, { region: "ap-southeast-2" });

    expect(second.id).toBe(first.id);
    const found = await iac.iacCloudCredentialService.findCredential({ actor: admin, projectId, stackId: null });
    expect(found?.region).toBe("ap-southeast-2");
  });

  test("should fall back to the project's credentials when the stack's own are removed", async () => {
    const { iac, save, claim, admin, projectId, stackId } = await setup();
    await save(null);
    await save(stackId, { region: "eu-west-1" });
    const { token } = await claim();

    await iac.iacCloudCredentialService.deleteCredential({ actor: admin, projectId, stackId });

    expect((await iac.iacExecutorService.getCloudCredential(token))?.region).toBe("us-east-1");
  });

  test("should refuse removing credentials that are not set", async () => {
    const { iac, admin, projectId } = await setup();

    await expect(
      iac.iacCloudCredentialService.deleteCredential({ actor: admin, projectId, stackId: null })
    ).rejects.toBeInstanceOf(EntityNotFoundError);
  });

  test("should refuse credentials for a stack of another project", async () => {
    const { iac, save } = await setup();
    const other = await createIacProject(h.db, h.factories, iac);

    await expect(save(other.stackId)).rejects.toBeInstanceOf(EntityNotFoundError);
    expect(
      await iac.iacCloudCredentialService.findCredential({
        actor: other.admin,
        projectId: other.projectId,
        stackId: other.stackId
      })
    ).toBeNull();
  });

  test("should refuse a Viewer saving or removing credentials, and let them read", async () => {
    const { iac, save, member, projectId, applyConnectionId } = await setup();
    await save(null);
    const viewer = await member(ProjectMembershipRole.Viewer);

    await expect(
      iac.iacCloudCredentialService.saveCredential({
        actor: viewer,
        projectId,
        stackId: null,
        appConnectionId: applyConnectionId,
        planAppConnectionId: null,
        region: "eu-west-1",
        sessionDurationSeconds: 900
      })
    ).rejects.toBeInstanceOf(PermissionDeniedError);
    await expect(
      iac.iacCloudCredentialService.deleteCredential({ actor: viewer, projectId, stackId: null })
    ).rejects.toBeInstanceOf(PermissionDeniedError);
    const found = await iac.iacCloudCredentialService.findCredential({ actor: viewer, projectId, stackId: null });
    expect(found?.region).toBe("us-east-1");
  });

  test("should refuse deleting an app connection that plans or applies still use", async () => {
    const { iac, save, claim, connection, applyConnectionId } = await setup();
    const planConnectionId = await connection("plan");
    await save(null, { planAppConnectionId: planConnectionId });
    const { token } = await claim();

    await expect(h.db(TableName.AppConnection).where({ id: planConnectionId }).delete()).rejects.toThrow(
      "iac_cloud_credentials_planappconnectionid_foreign"
    );
    await expect(h.db(TableName.AppConnection).where({ id: applyConnectionId }).delete()).rejects.toThrow(
      "iac_cloud_credentials_appconnectionid_foreign"
    );
    expect((await iac.iacExecutorService.getCloudCredential(token))?.appConnectionId).toBe(planConnectionId);
  });

  test("should not block deleting the organization that owns the connections and the project", async () => {
    const { save, connection, org, projectId } = await setup();
    await save(null, { planAppConnectionId: await connection("plan") });

    await h.db(TableName.Organization).where({ id: org.id }).delete();

    expect(await h.db(TableName.IacCloudCredential).where({ projectId })).toHaveLength(0);
  });
});
