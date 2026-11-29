import { TGroupMemberWriteStore, TOrgActors } from "../services/dependencies";
import { InMemoryGrantStore } from "./in-memory-grant-store";

export class InMemoryGroupMemberWriteStore implements TGroupMemberWriteStore {
  constructor(private readonly grantStore: InMemoryGrantStore) {}

  async removeFromGroupsOwnedByOrgs({ orgIds, userIds, identityIds }: TOrgActors): Promise<void> {
    const { groups, userGroupMembers, identityGroupMembers } = this.grantStore.rows;
    const owned = new Set(
      [...groups.values()].filter((group) => orgIds.includes(group.orgId)).map((group) => group.id)
    );
    [...userGroupMembers.values()]
      .filter((member) => owned.has(member.groupId) && userIds.includes(member.userId))
      .forEach((member) => userGroupMembers.delete(member.id));
    [...identityGroupMembers.values()]
      .filter((member) => owned.has(member.groupId) && identityIds.includes(member.identityId))
      .forEach((member) => identityGroupMembers.delete(member.id));
  }
}
