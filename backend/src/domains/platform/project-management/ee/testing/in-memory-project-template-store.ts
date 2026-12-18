import { ProjectType } from "@app/db/schemas";

import { ProjectTemplate, TProjectTemplateMembers, TProjectTemplateRecord } from "../models/project-template";
import { TProjectTemplateMemberWrites, TProjectTemplateStore } from "../services/dependencies";

type TMemberRow = { projectTemplateId: string; roles: string[] };

export class InMemoryProjectTemplateStore implements TProjectTemplateStore {
  rows = new Map<string, TProjectTemplateRecord>();

  userMembers: (TMemberRow & { membershipId: string })[] = [];

  groupMembers: (TMemberRow & { groupId: string })[] = [];

  identityMembers: (TMemberRow & { identityId: string })[] = [];

  // The org's own records a template can name, keyed by org id.
  orgUsers = new Map<string, { membershipId: string; username: string }[]>();

  orgGroups = new Map<string, { id: string; slug: string }[]>();

  orgIdentities = new Map<string, { id: string; name: string }[]>();

  addOrgUser(orgId: string, user: { membershipId: string; username: string }) {
    this.orgUsers.set(orgId, [...(this.orgUsers.get(orgId) ?? []), user]);
  }

  addOrgGroup(orgId: string, group: { id: string; slug: string }) {
    this.orgGroups.set(orgId, [...(this.orgGroups.get(orgId) ?? []), group]);
  }

  addOrgIdentity(orgId: string, identity: { id: string; name: string }) {
    this.orgIdentities.set(orgId, [...(this.orgIdentities.get(orgId) ?? []), identity]);
  }

  private static restore(row: TProjectTemplateRecord) {
    return ProjectTemplate.restore(structuredClone(row));
  }

  async findById(id: string) {
    const row = this.rows.get(id);
    return row ? InMemoryProjectTemplateStore.restore(row) : null;
  }

  async findByName({ orgId, name }: { orgId: string; name: string }) {
    const row = [...this.rows.values()].find((r) => r.orgId === orgId && r.name === name);
    return row ? InMemoryProjectTemplateStore.restore(row) : null;
  }

  async isNameTaken({ orgId, name }: { orgId: string; name: string }) {
    return Boolean(await this.findByName({ orgId, name }));
  }

  async listByOrg({ orgId, type }: { orgId: string; type?: ProjectType }) {
    return [...this.rows.values()]
      .filter((r) => r.orgId === orgId && (!type || r.type === type))
      .map((r) => InMemoryProjectTemplateStore.restore(r));
  }

  private readonly rootOrgOf = new Map<string, string>();

  // Places an org under a root org; an org never placed is its own root.
  placeOrg(orgId: string, rootOrgId: string): void {
    this.rootOrgOf.set(orgId, rootOrgId);
  }

  async countByTypeInOrgTree({ rootOrgId, type }: { rootOrgId: string; type: ProjectType }) {
    return [...this.rows.values()].filter(
      (r) => r.type === type && (this.rootOrgOf.get(r.orgId) ?? r.orgId) === rootOrgId
    ).length;
  }

  async findMembers(templateId: string): Promise<TProjectTemplateMembers> {
    const allUsers = [...this.orgUsers.values()].flat();
    const allGroups = [...this.orgGroups.values()].flat();
    const allIdentities = [...this.orgIdentities.values()].flat();
    return {
      users: this.userMembers
        .filter((m) => m.projectTemplateId === templateId)
        .map((m) => ({
          membershipId: m.membershipId,
          roles: m.roles,
          username: allUsers.find((u) => u.membershipId === m.membershipId)?.username ?? ""
        })),
      groups: this.groupMembers
        .filter((m) => m.projectTemplateId === templateId)
        .map((m) => ({
          groupId: m.groupId,
          roles: m.roles,
          groupSlug: allGroups.find((g) => g.id === m.groupId)?.slug ?? ""
        })),
      identities: this.identityMembers
        .filter((m) => m.projectTemplateId === templateId)
        .map((m) => ({
          identityId: m.identityId,
          roles: m.roles,
          identityName: allIdentities.find((i) => i.id === m.identityId)?.name ?? ""
        }))
    };
  }

  async insert(template: ProjectTemplate) {
    const record = structuredClone(template.toJSON());
    this.rows.set(record.id, record);
    return InMemoryProjectTemplateStore.restore(record);
  }

  async save(template: ProjectTemplate) {
    const record = structuredClone(template.toJSON());
    this.rows.set(record.id, record);
    return InMemoryProjectTemplateStore.restore(record);
  }

  async replaceMembers(templateId: string, { users, groups, identities }: TProjectTemplateMemberWrites) {
    if (users) {
      this.userMembers = [
        ...this.userMembers.filter((m) => m.projectTemplateId !== templateId),
        ...users.map((u) => ({ ...u, projectTemplateId: templateId }))
      ];
    }
    if (groups) {
      this.groupMembers = [
        ...this.groupMembers.filter((m) => m.projectTemplateId !== templateId),
        ...groups.map((g) => ({ ...g, projectTemplateId: templateId }))
      ];
    }
    if (identities) {
      this.identityMembers = [
        ...this.identityMembers.filter((m) => m.projectTemplateId !== templateId),
        ...identities.map((i) => ({ ...i, projectTemplateId: templateId }))
      ];
    }
  }

  async deleteById(id: string) {
    const row = this.rows.get(id);
    if (!row) return null;
    this.rows.delete(id);
    this.userMembers = this.userMembers.filter((m) => m.projectTemplateId !== id);
    this.groupMembers = this.groupMembers.filter((m) => m.projectTemplateId !== id);
    this.identityMembers = this.identityMembers.filter((m) => m.projectTemplateId !== id);
    return InMemoryProjectTemplateStore.restore(row);
  }

  async findOrgUserMemberships({ orgId, usernames }: { orgId: string; usernames: string[] }) {
    const wanted = new Set(usernames.map((name) => name.toLowerCase()));
    return (this.orgUsers.get(orgId) ?? []).filter((u) => wanted.has(u.username.toLowerCase()));
  }

  async findOrgGroups({ orgId, slugs }: { orgId: string; slugs: string[] }) {
    return (this.orgGroups.get(orgId) ?? []).filter((g) => slugs.includes(g.slug));
  }

  async findOrgIdentities({ orgId, identityIds }: { orgId: string; identityIds: string[] }) {
    return (this.orgIdentities.get(orgId) ?? []).filter((i) => identityIds.includes(i.id)).map(({ id }) => ({ id }));
  }

  snapshot() {
    return structuredClone({
      rows: [...this.rows.entries()],
      userMembers: this.userMembers,
      groupMembers: this.groupMembers,
      identityMembers: this.identityMembers
    });
  }

  restoreSnapshot(snapshot: ReturnType<InMemoryProjectTemplateStore["snapshot"]>) {
    this.rows = new Map(snapshot.rows);
    this.userMembers = snapshot.userMembers;
    this.groupMembers = snapshot.groupMembers;
    this.identityMembers = snapshot.identityMembers;
  }
}
