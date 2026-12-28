import { AccessScope, TableName } from "@app/db/schemas";
import { Actor } from "@app/domains/lib/actor-context";
import { poolStoreConnection, singleStoreConnection } from "@app/domains/lib/data-access";
import { randomId, setupIntegration } from "@app/domains/lib/testing/integration";

import { KnexGrantSeeder } from "../testing/knex-grant-seeder";
import { describeMembershipStoreContract, TMembershipStoreFixture } from "../testing/membership-store-contract";
import { GroupMemberStore } from "./group-member-store";
import { MembershipStore } from "./membership-store";
import { PrivilegeStore } from "./privilege-store";

describe("Membership stores on Postgres", () => {
  const h = setupIntegration();

  const postgresFixture = async (): Promise<TMembershipStoreFixture> => {
    const connection = poolStoreConnection(h.db, () => h.db);
    return {
      membershipStore: new MembershipStore(connection),
      privilegeStore: new PrivilegeStore(connection),
      seed: new KnexGrantSeeder(h.db),
      newOrg: async () => (await h.factories.organization()).id,
      newProject: async (orgId, overrides = {}) =>
        (await h.factories.project({ orgId, environments: [], ...overrides })).project.id,
      newUser: async () => (await h.factories.user()).id,
      newIdentity: async (orgId) => {
        const [identity] = await h
          .db(TableName.Identity)
          .insert({ name: `identity-${randomId()}`, orgId })
          .returning("id");
        return identity.id;
      }
    };
  };

  describeMembershipStoreContract("postgres", postgresFixture);
});

describe("Locking a user's project memberships on Postgres, against a group member removal", () => {
  const h = setupIntegration();

  const setup = async ({ isDirectMember }: { isDirectMember: boolean }) => {
    const seed = new KnexGrantSeeder(h.db);
    const org = await h.factories.organization();
    const { project } = await h.factories.project({ orgId: org.id, environments: [] });
    const user = await h.factories.user();
    const group = await seed.group({ orgId: org.id });
    await seed.groupMember({ groupId: group.id, userId: user.id });
    await seed.membership({
      scope: AccessScope.Project,
      orgId: org.id,
      projectId: project.id,
      actor: { groupId: group.id }
    });
    if (isDirectMember) {
      await seed.membership({
        scope: AccessScope.Project,
        orgId: org.id,
        projectId: project.id,
        actor: { userId: user.id }
      });
    }
    return { projectId: project.id, userId: user.id, groupId: group.id };
  };

  // Removes the user from the group while a lock on the group's project row is waiting for that removal to commit.
  const lockWhileRemovedFromGroup = async ({ projectId, userId, groupId }: Awaited<ReturnType<typeof setup>>) => {
    const removal = await h.db.transaction();
    const grant = await h.db.transaction();
    try {
      const { rows } = await removal.raw<{ rows: { pid: number }[] }>("SELECT pg_backend_pid() AS pid");
      await new GroupMemberStore(singleStoreConnection(removal)).removeMembers({
        groupId,
        actors: [Actor.user(userId)]
      });

      const locking = new MembershipStore(singleStoreConnection(grant)).lockUserProjectMemberships({
        projectId,
        userId
      });
      await vi.waitFor(async () => {
        const { rows: blocked } = await h.db.raw<{ rows: unknown[] }>(
          "SELECT 1 FROM pg_stat_activity WHERE ? = ANY(pg_blocking_pids(pid))",
          [rows[0].pid]
        );
        expect(blocked.length).toBeGreaterThan(0);
      });
      await removal.commit();
      return await locking;
    } finally {
      if (!removal.isCompleted()) await removal.rollback();
      if (!grant.isCompleted()) await grant.rollback();
    }
  };

  test("should not count a group the user left while waiting for its lock", async () => {
    // Setup
    const ctx = await setup({ isDirectMember: false });

    // Action
    const isMember = await lockWhileRemovedFromGroup(ctx);

    // Assert
    expect(isMember).toBe(false);
  });

  test("should still count a direct membership when the user leaves a group while waiting for its lock", async () => {
    // Setup
    const ctx = await setup({ isDirectMember: true });

    // Action
    const isMember = await lockWhileRemovedFromGroup(ctx);

    // Assert
    expect(isMember).toBe(true);
  });
});
