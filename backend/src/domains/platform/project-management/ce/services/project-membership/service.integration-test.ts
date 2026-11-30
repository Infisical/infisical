import { Knex } from "knex";

import { AccessScope, ProjectMembershipRole, TableName } from "@app/db/schemas";
import { setupIntegration } from "@app/domains/lib/testing/integration";
import { sealKnexTransaction } from "@app/domains/lib/transactions";
import { ActorRef } from "@app/domains/platform/access-control/ce/module";
import { PgSqlLock } from "@app/keystore/keystore";

import { buildProjectManagementModule } from "../../testing/project-management-module";
import { TProjectMemberAddition } from "./service";

// Polls pg_locks until a session waits on the advisory key, so the test knows the add is blocked on it rather than
// guessing with a sleep.
const waitForAdvisoryWaiter = async (db: Knex, key: number) => {
  for (let attempt = 0; attempt < 5000; attempt += 1) {
    // eslint-disable-next-line no-await-in-loop
    const waiting: { rows: unknown[] } = await db.raw(
      `SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted AND objid = (?::bigint & x'ffffffff'::bigint)`,
      [key]
    );
    if (waiting.rows.length) return;
  }
  throw new Error(`Nothing waited on advisory lock ${key}`);
};

describe("ProjectMembershipService on Postgres", () => {
  const h = setupIntegration();

  // A legacy membership service adding a user to a project in its own Knex transaction, as membership-user does.
  test("should never leave a project member without org access when the add races an org removal", async () => {
    // Setup
    const { projectMembershipService } = buildProjectManagementModule(h.db).projectManagement;
    const org = await h.factories.organization();
    const user = await h.factories.user();
    const orgMembership = await h.factories.orgMembership({ orgId: org.id, userId: user.id });
    const { project } = await h.factories.project({ orgId: org.id, environments: [] });
    const addition: TProjectMemberAddition = {
      scope: { scope: AccessScope.Project, orgId: org.id, projectId: project.id },
      rootOrgId: org.id,
      roles: [{ role: ProjectMembershipRole.Viewer, isTemporary: false }],
      customRoleIds: new Map()
    };
    const orgRemoval = await h.db.transaction();
    await orgRemoval.raw("SELECT pg_advisory_xact_lock(?)", [PgSqlLock.OrgAccessReconcile(user.id)]);

    // Action
    const adding = h.db.transaction((tx) =>
      projectMembershipService.within(sealKnexTransaction(tx)).addMembers({
        addition,
        actors: [ActorRef.user(user.id)],
        ifAlreadyMember: "skip"
      })
    );
    await waitForAdvisoryWaiter(h.db, PgSqlLock.OrgAccessReconcile(user.id));
    await orgRemoval(TableName.MembershipRole).where({ membershipId: orgMembership.id }).delete();
    await orgRemoval(TableName.Membership).where({ id: orgMembership.id }).delete();
    await orgRemoval.commit();

    // Assert
    await expect(adding).rejects.toThrow("is no longer an active member of this organization");
    const projectRows = await h
      .db(TableName.Membership)
      .where({ scope: AccessScope.Project, scopeProjectId: project.id });
    expect(projectRows).toHaveLength(0);
  });

  test("should write nothing when the caller's transaction rolls back after the add", async () => {
    // Setup
    const { projectMembershipService } = buildProjectManagementModule(h.db).projectManagement;
    const org = await h.factories.organization();
    const user = await h.factories.user();
    await h.factories.orgMembership({ orgId: org.id, userId: user.id });
    const { project } = await h.factories.project({ orgId: org.id, environments: [] });
    const addition: TProjectMemberAddition = {
      scope: { scope: AccessScope.Project, orgId: org.id, projectId: project.id },
      rootOrgId: org.id,
      roles: [{ role: ProjectMembershipRole.Member, isTemporary: false }],
      customRoleIds: new Map()
    };

    // Action
    const result = h.db.transaction(async (tx) => {
      await projectMembershipService.within(sealKnexTransaction(tx)).addMembers({
        addition,
        actors: [ActorRef.user(user.id)],
        ifAlreadyMember: "skip"
      });
      throw new Error("project keys failed");
    });

    // Assert
    await expect(result).rejects.toThrow("project keys failed");
    const projectRows = await h
      .db(TableName.Membership)
      .where({ scope: AccessScope.Project, scopeProjectId: project.id });
    expect(projectRows).toHaveLength(0);
  });
});
