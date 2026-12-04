import { ProjectType, TableName } from "@app/db/schemas";
import { setupIntegration } from "@app/domains/lib/testing/integration";

import { PamAccountType } from "../pam/pam-enums";
import { pamAccountDALFactory } from "./pam-account-dal";

const DAY_MS = 24 * 60 * 60 * 1000;

describe("pamAccountDAL.getUsageByRootOrg on Postgres", () => {
  const h = setupIntegration();

  const pamProject = async (orgId: string) =>
    (await h.factories.project({ orgId, type: ProjectType.PAM, environments: [] })).project.id;

  const template = async (projectId: string, type: PamAccountType) => {
    const [row] = await h
      .db(TableName.PamAccountTemplate)
      .insert({ projectId, name: `template-${type}-${projectId}`, type })
      .returning("id");
    return row.id as string;
  };

  const account = async (projectId: string, templateId: string, name: string, nextRotationAt: Date | null = null) => {
    const [row] = await h
      .db(TableName.PamAccount)
      .insert({
        projectId,
        templateId,
        name,
        nextRotationAt,
        encryptedCredentials: Buffer.from("x"),
        encryptedConnectionDetails: Buffer.from("x")
      })
      .returning("id");
    return row.id as string;
  };

  const session = (projectId: string, accountId: string, startedAt: Date | null) =>
    h.db(TableName.PamSession).insert({
      projectId,
      accountId,
      accountType: "postgres",
      accountName: "account",
      actorName: "actor",
      actorEmail: "actor@integration.test",
      actorIp: "127.0.0.1",
      actorUserAgent: "integration",
      status: "ended",
      expiresAt: new Date(),
      startedAt
    });

  const usageFor = async (rootOrgId: string) => {
    const usage = await pamAccountDALFactory(h.db).getUsageByRootOrg();
    return { row: usage.find((r) => r.rootOrgId === rootOrgId), orgIds: usage.map((r) => r.rootOrgId) };
  };

  test("should roll a sub-org's accounts up into its root org's totals and per-type counts", async () => {
    // Setup
    const root = await h.factories.organization();
    const subOrg = await h.factories.organization({ rootOrgId: root.id, parentOrgId: root.id });
    const rootProjectId = await pamProject(root.id);
    const subProjectId = await pamProject(subOrg.id);

    const rootPostgres = await template(rootProjectId, PamAccountType.Postgres);
    const rootSsh = await template(rootProjectId, PamAccountType.SSH);
    const subPostgres = await template(subProjectId, PamAccountType.Postgres);
    await account(rootProjectId, rootPostgres, "pg-1");
    await account(rootProjectId, rootPostgres, "pg-2");
    await account(rootProjectId, rootSsh, "ssh-1");
    await account(subProjectId, subPostgres, "sub-pg-1");

    // Action
    const { row, orgIds } = await usageFor(root.id);

    // Assert
    expect(row).toMatchObject({ accounts: 4, accountsByType: { postgres: 3, ssh: 1 } });
    expect(orgIds).not.toContain(subOrg.id);
  });

  test("should count only accounts with a scheduled rotation as rotating", async () => {
    // Setup
    const root = await h.factories.organization();
    const projectId = await pamProject(root.id);
    const templateId = await template(projectId, PamAccountType.Postgres);
    const scheduled = await account(projectId, templateId, "scheduled", new Date(Date.now() + DAY_MS));
    // Both can rotate themselves; only the scheduled one has a next rotation, as when a template's schedule is off.
    const unscheduled = await account(projectId, templateId, "unscheduled");
    for (const id of [scheduled, unscheduled]) {
      // eslint-disable-next-line no-await-in-loop
      await h.db(TableName.PamAccount).where({ id }).update({ rotationAccountId: id, credentialConfigured: true });
    }

    // Action
    const { row } = await usageFor(root.id);

    // Assert
    expect(row).toMatchObject({ accounts: 2, rotatingAccounts: 1 });
  });

  test("should count each account once for sessions that started in the last 30 days", async () => {
    // Setup
    const root = await h.factories.organization();
    const projectId = await pamProject(root.id);
    const templateId = await template(projectId, PamAccountType.Postgres);
    const usedTwice = await account(projectId, templateId, "used-twice");
    const usedLongAgo = await account(projectId, templateId, "used-long-ago");
    const failedLaunch = await account(projectId, templateId, "failed-launch");
    await session(projectId, usedTwice, new Date());
    await session(projectId, usedTwice, new Date());
    await session(projectId, usedLongAgo, new Date(Date.now() - 40 * DAY_MS));
    await session(projectId, failedLaunch, null);

    // Action
    const { row } = await usageFor(root.id);

    // Assert
    expect(row?.accountsWithSessionsLast30Days).toBe(1);
  });

  test("should report zeros for a root org whose PAM project has no accounts", async () => {
    // Setup
    const root = await h.factories.organization();
    await pamProject(root.id);

    // Action
    const { row } = await usageFor(root.id);

    // Assert
    expect(row).toEqual({
      rootOrgId: root.id,
      accounts: 0,
      accountsByType: {},
      rotatingAccounts: 0,
      accountsWithSessionsLast30Days: 0
    });
  });

  test("should leave out accounts in a PAM project pending deletion", async () => {
    // Setup
    const root = await h.factories.organization();
    const liveProjectId = await pamProject(root.id);
    const deletedProjectId = await pamProject(root.id);
    await account(liveProjectId, await template(liveProjectId, PamAccountType.Postgres), "live");
    await account(deletedProjectId, await template(deletedProjectId, PamAccountType.Postgres), "deleted");
    await h
      .db(TableName.Project)
      .where({ id: deletedProjectId })
      .update({ deleteAfter: new Date(Date.now() + DAY_MS) });

    // Action
    const { row } = await usageFor(root.id);

    // Assert
    expect(row?.accounts).toBe(1);
  });
});
