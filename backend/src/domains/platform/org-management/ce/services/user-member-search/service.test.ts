import { randomUUID } from "node:crypto";

import { describe, expect, test, vi } from "vitest";

import { AccessScope, TUsersInsert } from "@app/db/schemas";
import { buildAccessControl } from "@app/domains/platform/access-control/ce/testing/build-access-control";
import { TSeedRole } from "@app/domains/platform/access-control/ce/testing/grant-fixture";
import { InMemoryUserStore } from "@app/domains/platform/user-accounts/ce/testing/in-memory-user-store";

import { UserMemberSearchService } from "./service";

const ORG_ID = randomUUID();

const arrange = () => {
  const access = buildAccessControl();
  const userStore = new InMemoryUserStore();
  const userService = { listUsersByIds: (ids: string[]) => userStore.listByIds(ids) };
  const service = new UserMemberSearchService(access.membershipService, userService);
  const member = async (
    user: Partial<TUsersInsert> = {},
    membership: { orgId?: string; roles?: TSeedRole[]; isActive?: boolean; status?: string } = {}
  ) => {
    const row = userStore.add(user);
    await access.seed.membership({
      scope: AccessScope.Organization,
      orgId: membership.orgId ?? ORG_ID,
      actor: { userId: row.id },
      roles: membership.roles,
      isActive: membership.isActive,
      status: membership.status
    });
    return row;
  };
  return { service, access, userStore, userService, member };
};

describe("UserMemberSearchService.searchUserMembers", () => {
  test("should match the first name, last name, username and email joined by spaces, ignoring case", async () => {
    // Setup
    const { service, member } = arrange();
    const lee = await member({ firstName: "Sarah", lastName: "Lee", username: "slee", email: "slee@acme.com" });
    await member({ firstName: "Sarah", lastName: "Jones", username: "sjones", email: "sjones@acme.com" });

    // Action
    const byFullName = await service.searchUserMembers({ orgId: ORG_ID, search: "SARAH LEE", limit: 20 });
    const acrossParts = await service.searchUserMembers({ orgId: ORG_ID, search: "lee slee", limit: 20 });

    // Assert
    const expected = { id: lee.id, email: "slee@acme.com", username: "slee", firstName: "Sarah", lastName: "Lee" };
    expect(byFullName).toEqual([expected]);
    expect(acrossParts).toEqual([expected]);
  });

  test("should skip names that aren't set when joining them", async () => {
    // Setup
    const { service, member } = arrange();
    const user = await member({ firstName: "Sarah", lastName: null, username: "sarah", email: null });

    // Action
    const found = await service.searchUserMembers({ orgId: ORG_ID, search: "sarah sarah", limit: 20 });

    // Assert
    expect(found.map(({ id }) => id)).toEqual([user.id]);
  });

  test("should treat the search as plain text", async () => {
    // Setup
    const { service, member } = arrange();
    await member({ firstName: "Sarah" });

    // Action
    const found = await service.searchUserMembers({ orgId: ORG_ID, search: "%", limit: 20 });

    // Assert
    expect(found).toEqual([]);
  });

  test("should find members in any status, active or not, and leave out ghosts and members holding no role", async () => {
    // Setup
    const { service, member } = arrange();
    const invited = await member({ firstName: "Sarah" }, { status: "invited" });
    const inactive = await member({ firstName: "Sarah" }, { isActive: false });
    await member({ firstName: "Sarah", isGhost: true });
    await member({ firstName: "Sarah" }, { roles: [] });
    await member({ firstName: "Sarah" }, { orgId: randomUUID() });

    // Action
    const found = await service.searchUserMembers({ orgId: ORG_ID, search: "sarah", limit: 20 });

    // Assert
    expect(found.map(({ id }) => id).sort()).toEqual([invited.id, inactive.id].sort());
  });

  test("should leave out users who reach the org only through a project membership", async () => {
    // Setup
    const { service, access, userStore } = arrange();
    const user = userStore.add({ firstName: "Sarah" });
    await access.seed.membership({
      scope: AccessScope.Project,
      orgId: ORG_ID,
      projectId: randomUUID(),
      actor: { userId: user.id }
    });

    // Action
    const found = await service.searchUserMembers({ orgId: ORG_ID, search: "sarah", limit: 20 });

    // Assert
    expect(found).toEqual([]);
  });

  test("should answer at most limit members and stop reading users once enough match", async () => {
    // Setup
    const { service, userService, member } = arrange();
    await Promise.all(Array.from({ length: 1001 }, () => member({ firstName: "Sarah" })));
    const listUsersByIds = vi.spyOn(userService, "listUsersByIds");

    // Action
    const found = await service.searchUserMembers({ orgId: ORG_ID, search: "sarah", limit: 20 });

    // Assert
    expect(found).toHaveLength(20);
    expect(listUsersByIds).toHaveBeenCalledTimes(1);
  });
});

describe("UserMemberSearchService.findUserMember", () => {
  test("should answer the member's profile", async () => {
    // Setup
    const { service, member } = arrange();
    const user = await member({ firstName: "Sarah", lastName: "Lee", username: "slee", email: "slee@acme.com" });

    // Action
    const found = await service.findUserMember({ orgId: ORG_ID, userId: user.id });

    // Assert
    expect(found).toEqual({
      id: user.id,
      email: "slee@acme.com",
      username: "slee",
      firstName: "Sarah",
      lastName: "Lee"
    });
  });

  test("should answer null for a user who isn't a member, holds no role or is a ghost", async () => {
    // Setup
    const { service, userStore, member } = arrange();
    const outsider = userStore.add();
    const roleless = await member({}, { roles: [] });
    const ghost = await member({ isGhost: true });

    // Action
    const found = await Promise.all(
      [outsider, roleless, ghost].map(({ id }) => service.findUserMember({ orgId: ORG_ID, userId: id }))
    );

    // Assert
    expect(found).toEqual([null, null, null]);
  });
});
