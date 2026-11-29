import { Knex } from "knex";

import { AccessScope, OrgMembershipRole, ProjectMembershipRole, TableName } from "@app/db/schemas";
import { setupIntegration } from "@app/domains/lib/testing/integration";
import { sealKnexTransaction } from "@app/domains/lib/transactions";
import { PgSqlLock } from "@app/keystore/keystore";

import { ACCESS_CONTROL_LOCK_IDS } from "../../data-access/access-control-locks";
import { ActorRef } from "../../models/actor-ref";
import { accessControlServices } from "../../testing/access-control-services";

// Polls pg_locks until a session waits on the advisory key, so the test knows the write is blocked on it rather than
// guessing with a sleep. Fails when nothing waits within the attempts.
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

const ORG_ADMIN_REFUSAL =
  "This action would leave the organization with no admin. Promote another user to admin first.";
const PROJECT_ROLES = Object.values(ProjectMembershipRole);

describe("Access Control locks", () => {
  test("should take the exact keys legacy writers take", () => {
    // Setup
    const id = "6f1c2b3a-1111-4111-8111-111111111111";

    // Action
    const keys = [
      ACCESS_CONTROL_LOCK_IDS.orgAccessReconcile(id),
      ACCESS_CONTROL_LOCK_IDS.orgAccessReconcileScope(id),
      ACCESS_CONTROL_LOCK_IDS.lastAdminGuard("org", id),
      ACCESS_CONTROL_LOCK_IDS.lastAdminGuard("project", id)
    ];

    // Assert
    expect(keys).toEqual([
      PgSqlLock.OrgAccessReconcile(id),
      PgSqlLock.OrgAccessReconcileScope(id),
      PgSqlLock.LastAdminGuard("org", id),
      PgSqlLock.LastAdminGuard("project", id)
    ]);
  });
});

describe("MembershipService on Postgres", () => {
  const h = setupIntegration();

  test("should leave one admin when the org's two admins are removed at once", async () => {
    // Setup
    const { membershipService } = accessControlServices(h.db);
    const org = await h.factories.organization();
    const [first, second] = await Promise.all([h.factories.user(), h.factories.user()]);
    await h.factories.orgMembership({ orgId: org.id, userId: first.id });
    await h.factories.orgMembership({ orgId: org.id, userId: second.id });
    const remove = (userId: string) =>
      membershipService.removeMembers({
        scope: { scope: AccessScope.Organization, orgId: org.id },
        actors: [ActorRef.user(userId)],
        mustRetainRole: {
          role: OrgMembershipRole.Admin,
          scope: { scope: "org", orgId: org.id },
          refusal: ORG_ADMIN_REFUSAL
        }
      });

    // Action
    const results = await Promise.allSettled([remove(first.id), remove(second.id)]);

    // Assert
    expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
    const left = await h.db(TableName.Membership).where({ scope: AccessScope.Organization, scopeOrgId: org.id });
    expect(left).toHaveLength(1);
  });

  test("should wait for a legacy holder of the actor's org-access lock and see the removal it committed", async () => {
    // Setup
    const { membershipService } = accessControlServices(h.db);
    const org = await h.factories.organization();
    const user = await h.factories.user();
    const orgMembership = await h.factories.orgMembership({ orgId: org.id, userId: user.id });
    const { project } = await h.factories.project({ orgId: org.id, environments: [] });
    const legacyRemoval = await h.db.transaction();
    await legacyRemoval.raw("SELECT pg_advisory_xact_lock(?)", [PgSqlLock.OrgAccessReconcile(user.id)]);

    // Action
    const adding = membershipService.addMembers({
      scope: { scope: AccessScope.Project, orgId: org.id, projectId: project.id },
      actors: [ActorRef.user(user.id)],
      roles: [{ role: ProjectMembershipRole.Viewer, isTemporary: false }],
      builtInRoles: PROJECT_ROLES,
      plan: { customRoles: true, temporaryAccess: true },
      parentAccess: { rootOrgId: org.id }
    });
    await waitForAdvisoryWaiter(h.db, PgSqlLock.OrgAccessReconcile(user.id));
    await legacyRemoval(TableName.MembershipRole).where({ membershipId: orgMembership.id }).delete();
    await legacyRemoval(TableName.Membership).where({ id: orgMembership.id }).delete();
    await legacyRemoval.commit();

    // Assert
    await expect(adding).rejects.toThrow("is no longer an active member of this organization");
    const projectRows = await h
      .db(TableName.Membership)
      .where({ scope: AccessScope.Project, scopeProjectId: project.id });
    expect(projectRows).toHaveLength(0);
  });

  test("should drop what it wrote inside a legacy transaction that rolls back", async () => {
    // Setup
    const { membershipService } = accessControlServices(h.db);
    const org = await h.factories.organization();
    const user = await h.factories.user();

    // Action
    const result = h.db.transaction(async (trx) => {
      await membershipService.within(sealKnexTransaction(trx)).addMembers({
        scope: { scope: AccessScope.Organization, orgId: org.id },
        actors: [ActorRef.user(user.id)],
        roles: [{ role: OrgMembershipRole.Admin, isTemporary: false }],
        customRoleIds: new Map()
      });
      throw new Error("legacy caller failed");
    });

    // Assert
    await expect(result).rejects.toThrow("legacy caller failed");
    const rows = await h.db(TableName.Membership).where({ scope: AccessScope.Organization, scopeOrgId: org.id });
    expect(rows).toHaveLength(0);
  });
});
