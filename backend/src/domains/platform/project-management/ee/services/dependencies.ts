import { ProjectType } from "@app/db/schemas";
import { TReadOptions } from "@app/domains/lib/data-access";
import { TStoreLocks } from "@app/domains/lib/transactions";

import { ProjectTemplate, TProjectTemplateMembers } from "../models/project-template";
import { ProjectTemplateLink } from "../models/project-template-link";
import { ProjectTemplateV2 } from "../models/project-template-v2";

export type TProjectTemplateMemberWrites = {
  users?: { membershipId: string; roles: string[] }[];
  groups?: { groupId: string; roles: string[] }[];
  identities?: { identityId: string; roles: string[] }[];
};

export type TProjectTemplateStore = {
  findById(id: string, options?: TReadOptions): Promise<ProjectTemplate | null>;
  findByName(input: { orgId: string; name: string }, options?: TReadOptions): Promise<ProjectTemplate | null>;
  listByOrg(input: { orgId: string; type?: ProjectType }, options?: TReadOptions): Promise<ProjectTemplate[]>;
  // Across a root org and its sub-orgs (declared read of organizations for the tree).
  countByTypeInOrgTree(input: { rootOrgId: string; type: ProjectType }, options?: TReadOptions): Promise<number>;
  findMembers(templateId: string, options?: TReadOptions): Promise<TProjectTemplateMembers>;
  insert(template: ProjectTemplate): Promise<ProjectTemplate>;
  save(template: ProjectTemplate): Promise<ProjectTemplate>;
  // Replaces each member kind given; a kind left out keeps its members.
  replaceMembers(templateId: string, members: TProjectTemplateMemberWrites): Promise<void>;
  // Members go with it (foreign key cascade).
  deleteById(id: string): Promise<ProjectTemplate | null>;
  // Declared reads of User Accounts, Access Control and Machine Identities tables, until those domains expose them.
  findOrgUserMemberships(
    input: { orgId: string; usernames: string[] },
    options?: TReadOptions
  ): Promise<{ membershipId: string; username: string }[]>;
  findOrgGroups(
    input: { orgId: string; slugs: string[] },
    options?: TReadOptions
  ): Promise<{ id: string; slug: string }[]>;
  findOrgIdentities(input: { orgId: string; identityIds: string[] }, options?: TReadOptions): Promise<{ id: string }[]>;
};

// Declared reads of tables no domain owns yet (users, identities).
export type TProjectPrivilegeLookupStore = {
  findUser(
    userId: string,
    options?: TReadOptions
  ): Promise<{
    username: string;
    email: string | null;
    firstName: string | null;
    lastName: string | null;
    superAdmin: boolean;
  } | null>;
  findIdentity(identityId: string, options?: TReadOptions): Promise<{ name: string } | null>;
};

export type TPage = { offset: number; limit: number };

export type TProjectTemplateV2Store = {
  findById(id: string, options?: TReadOptions): Promise<ProjectTemplateV2 | null>;
  findByName(input: { orgId: string; name: string }, options?: TReadOptions): Promise<ProjectTemplateV2 | null>;
  // Ordered by name.
  listByOrg(
    input: { orgId: string; type?: ProjectType } & TPage,
    options?: TReadOptions
  ): Promise<{ templates: ProjectTemplateV2[]; totalCount: number }>;
  // Across a root org and its sub-orgs (declared read of organizations for the tree).
  countByTypeInOrgTree(input: { rootOrgId: string; type: ProjectType }, options?: TReadOptions): Promise<number>;
  insert(template: ProjectTemplateV2): Promise<ProjectTemplateV2>;
  // Writes only while the stored revision is still `basedOnRevision`; null when another save got there first.
  saveIfUnchangedSince(template: ProjectTemplateV2, basedOnRevision: number): Promise<ProjectTemplateV2 | null>;
  // Project links and resource links go with it (foreign key cascade); the projects keep their resources.
  deleteById(id: string): Promise<ProjectTemplateV2 | null>;
};

export type TProjectTemplateLinkStore = {
  insert(link: ProjectTemplateLink): Promise<ProjectTemplateLink>;
  // Oldest first.
  listByTemplate(
    input: { templateId: string } & TPage,
    options?: TReadOptions
  ): Promise<{ links: ProjectTemplateLink[]; totalCount: number }>;
  // Templates with no links are left out of the map.
  countByTemplates(templateIds: string[], options?: TReadOptions): Promise<Map<string, number>>;
};

// Declared reads of User Accounts, Access Control and Machine Identities tables, until those domains expose them.
// Each is scoped to the org, so an id from another org reads as missing.
export type TProjectTemplateMemberLookupStore = {
  findOrgUsersByUsernames(
    input: { orgId: string; usernames: string[] },
    options?: TReadOptions
  ): Promise<{ userId: string; username: string }[]>;
  findOrgUsersByIds(
    input: { orgId: string; userIds: string[] },
    options?: TReadOptions
  ): Promise<{ userId: string; username: string }[]>;
  findOrgGroupsBySlugs(
    input: { orgId: string; slugs: string[] },
    options?: TReadOptions
  ): Promise<{ groupId: string; slug: string }[]>;
  findOrgGroupsByIds(
    input: { orgId: string; groupIds: string[] },
    options?: TReadOptions
  ): Promise<{ groupId: string; slug: string }[]>;
  findOrgIdentitiesByIds(
    input: { orgId: string; identityIds: string[] },
    options?: TReadOptions
  ): Promise<{ identityId: string; name: string }[]>;
};

export type TProjectManagementEeStores = {
  projectTemplateStore: TProjectTemplateStore;
  projectTemplateV2Store: TProjectTemplateV2Store;
  projectTemplateLinkStore: TProjectTemplateLinkStore;
  locks: TStoreLocks;
};
