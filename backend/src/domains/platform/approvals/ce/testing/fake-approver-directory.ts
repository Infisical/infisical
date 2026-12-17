import { randomUUID } from "node:crypto";

import type {
  TGroupMemberService,
  TGroupService,
  TMembershipService,
  TMembershipsTransaction
} from "@app/domains/platform/access-control/ce/module";
import type { TUserService } from "@app/domains/platform/user-accounts/ce/module";

type TGroupRow = { id: string; orgId: string; name: string; members: Set<string> };
type TGroups = Awaited<ReturnType<TGroupService["findUserGroupsInOrg"]>>;
type TUsers = Awaited<ReturnType<TUserService["listUsersByIds"]>>;

// Groups and users as Access Control and User Accounts answer for them, over one in-memory list. Reads outside a
// transaction and through membershipService.within(tx) see the same rows, so a change between them shows in the second.
export class FakeApproverDirectory {
  private readonly groups = new Map<string, TGroupRow>();

  private readonly users = new Map<string, { id: string; firstName: string; lastName: string; username: string }>();

  private afterGroupReadHook: (() => Promise<void>) | null = null;

  addGroup(orgId: string, memberIds: string[] = [], name = "Approvers"): string {
    const id = randomUUID();
    this.groups.set(id, { id, orgId, name, members: new Set(memberIds) });
    return id;
  }

  removeFromGroup(groupId: string, userId: string): void {
    this.groups.get(groupId)?.members.delete(userId);
  }

  addUser(id: string, firstName: string, lastName = ""): void {
    this.users.set(id, { id, firstName, lastName, username: `${firstName.toLowerCase()}@example.com` });
  }

  // Runs once, right after the next group read outside a transaction.
  onceAfterGroupRead(hook: () => Promise<void>): void {
    this.afterGroupReadHook = hook;
  }

  private userGroups(orgId: string, userId: string): TGroups {
    return [...this.groups.values()]
      .filter((group) => group.orgId === orgId && group.members.has(userId))
      .map((group) => ({ id: group.id, orgId: group.orgId, name: group.name })) as unknown as TGroups;
  }

  readonly groupService: Pick<TGroupService, "findUserGroupsInOrg" | "findGroupsByIds"> = {
    findUserGroupsInOrg: async ({ orgId, userId }) => {
      const found = this.userGroups(orgId, userId);
      const hook = this.afterGroupReadHook;
      if (hook) {
        this.afterGroupReadHook = null;
        await hook();
      }
      return found;
    },
    findGroupsByIds: async ({ ids }) =>
      ids.flatMap((id) => {
        const group = this.groups.get(id);
        return group ? [{ id: group.id, orgId: group.orgId, name: group.name }] : [];
      }) as unknown as TGroups
  };

  readonly groupMemberService: Pick<TGroupMemberService, "listUserIdsByGroupIds"> = {
    listUserIdsByGroupIds: async (groupIds) =>
      new Map(groupIds.map((id) => [id, [...(this.groups.get(id)?.members ?? [])]]))
  };

  readonly membershipService: Pick<TMembershipService, "listMembers" | "within"> = {
    listMembers: async () => {
      throw new Error("FakeApproverDirectory.membershipService.listMembers was called but the test did not set it");
    },
    within: () =>
      ({
        findUserGroupsInOrg: async ({ orgId, userId }: { orgId: string; userId: string }) =>
          this.userGroups(orgId, userId)
      }) as unknown as TMembershipsTransaction
  };

  readonly userService: Pick<TUserService, "listUsersByIds"> = {
    listUsersByIds: async (userIds) =>
      userIds.flatMap((id) => {
        const user = this.users.get(id);
        return user ? [user] : [];
      }) as unknown as TUsers
  };
}
