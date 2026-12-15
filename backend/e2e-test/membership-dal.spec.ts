import { afterAll, beforeAll, describe, expect, test } from "vitest";

import { OrgMembershipRole, ProjectMembershipRole } from "@app/db/schemas";
import { Actor } from "@app/domains/lib/actor-context";
import { sealKnexTransaction } from "@app/domains/lib/transactions";
import { accessControlServices } from "@app/domains/platform/access-control/ce/testing/access-control-services";
import { membershipDALFactory } from "@app/services/membership/membership-dal";

import { createIsolatedOrgAndProject } from "./testUtils/fixtures";
import { createProjectGroup } from "./testUtils/groups";
import { waitUntilBlockedBy } from "./testUtils/poll";
import { addUserMembership, createUser, deleteUsers } from "./testUtils/users";

const membershipDAL = membershipDALFactory(testDb);
const { groupMemberService } = accessControlServices(testDb);

describe("membershipDAL.lockUserProjectMemberships", () => {
  let fixture: Awaited<ReturnType<typeof createIsolatedOrgAndProject>>;
  const userIds: string[] = [];

  const createOrgUser = async (label: string) => {
    const { userId } = await createUser(label);
    userIds.push(userId);
    await addUserMembership({ userId, orgId: fixture.orgId, role: OrgMembershipRole.Member });
    return userId;
  };

  const lockWhileRemovedFromGroup = async (userId: string, group: Awaited<ReturnType<typeof createProjectGroup>>) => {
    const removal = await testDb.transaction();
    const grant = await testDb.transaction();
    try {
      const { rows } = await removal.raw("select pg_backend_pid() as pid");
      await groupMemberService
        .within(sealKnexTransaction(removal))
        .removeMembers({ groupId: group.id, actors: [Actor.user(userId)] });

      const isMember = membershipDAL.lockUserProjectMemberships({ projectId: fixture.projectId, userId }, grant);
      await waitUntilBlockedBy(rows[0].pid as number);
      await removal.commit();

      return await isMember;
    } finally {
      if (!removal.isCompleted()) await removal.rollback();
      if (!grant.isCompleted()) await grant.rollback();
    }
  };

  beforeAll(async () => {
    fixture = await createIsolatedOrgAndProject("membership-lock");
  });

  afterAll(async () => {
    await fixture.cleanup();
    await deleteUsers(userIds);
  });

  test("does not count a group the user was removed from while waiting for its lock", async () => {
    const userId = await createOrgUser("group-only");
    const group = await createProjectGroup({ orgId: fixture.orgId, projectId: fixture.projectId, userIds: [userId] });

    expect(await lockWhileRemovedFromGroup(userId, group)).toBe(false);
  });

  test("still counts a direct membership when the user leaves a group while waiting for its lock", async () => {
    const userId = await createOrgUser("direct-and-group");
    await addUserMembership({
      userId,
      orgId: fixture.orgId,
      projectId: fixture.projectId,
      role: ProjectMembershipRole.Member
    });
    const group = await createProjectGroup({ orgId: fixture.orgId, projectId: fixture.projectId, userIds: [userId] });

    expect(await lockWhileRemovedFromGroup(userId, group)).toBe(true);
  });
});
