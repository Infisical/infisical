import { TProjectTemplateMemberLookupStore } from "../services/dependencies";

type TOrgUser = { userId: string; username: string };
type TOrgGroup = { groupId: string; slug: string };
type TOrgIdentity = { identityId: string; name: string };

export class InMemoryProjectTemplateMemberLookupStore implements TProjectTemplateMemberLookupStore {
  private readonly users = new Map<string, TOrgUser[]>();

  private readonly groups = new Map<string, TOrgGroup[]>();

  private readonly identities = new Map<string, TOrgIdentity[]>();

  addOrgUser(orgId: string, user: TOrgUser) {
    this.users.set(orgId, [...(this.users.get(orgId) ?? []), user]);
  }

  addOrgGroup(orgId: string, group: TOrgGroup) {
    this.groups.set(orgId, [...(this.groups.get(orgId) ?? []), group]);
  }

  addOrgIdentity(orgId: string, identity: TOrgIdentity) {
    this.identities.set(orgId, [...(this.identities.get(orgId) ?? []), identity]);
  }

  removeOrgUser(orgId: string, userId: string) {
    this.users.set(
      orgId,
      (this.users.get(orgId) ?? []).filter((user) => user.userId !== userId)
    );
  }

  async findOrgUsersByUsernames({ orgId, usernames }: { orgId: string; usernames: string[] }) {
    const wanted = new Set(usernames.map((name) => name.toLowerCase()));
    return (this.users.get(orgId) ?? []).filter((user) => wanted.has(user.username.toLowerCase()));
  }

  async findOrgUsersByIds({ orgId, userIds }: { orgId: string; userIds: string[] }) {
    return (this.users.get(orgId) ?? []).filter((user) => userIds.includes(user.userId));
  }

  async findOrgGroupsBySlugs({ orgId, slugs }: { orgId: string; slugs: string[] }) {
    return (this.groups.get(orgId) ?? []).filter((group) => slugs.includes(group.slug));
  }

  async findOrgGroupsByIds({ orgId, groupIds }: { orgId: string; groupIds: string[] }) {
    return (this.groups.get(orgId) ?? []).filter((group) => groupIds.includes(group.groupId));
  }

  async findOrgIdentitiesByIds({ orgId, identityIds }: { orgId: string; identityIds: string[] }) {
    return (this.identities.get(orgId) ?? []).filter((identity) => identityIds.includes(identity.identityId));
  }
}
