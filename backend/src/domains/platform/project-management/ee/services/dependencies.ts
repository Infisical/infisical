import { ProjectType } from "@app/db/schemas";
import { TReadOptions } from "@app/domains/lib/data-access";
import { TStoreLocks } from "@app/domains/lib/transactions";

import { ProjectTemplate, TProjectTemplateMembers } from "../models/project-template";

export type TProjectTemplateMemberWrites = {
  users?: { membershipId: string; roles: string[] }[];
  groups?: { groupId: string; roles: string[] }[];
  identities?: { identityId: string; roles: string[] }[];
};

export type TProjectTemplateStore = {
  findById(id: string, options?: TReadOptions): Promise<ProjectTemplate | null>;
  findByName(input: { orgId: string; name: string }, options?: TReadOptions): Promise<ProjectTemplate | null>;
  listByOrg(input: { orgId: string; type?: ProjectType }, options?: TReadOptions): Promise<ProjectTemplate[]>;
  // Templates of one type across a root org and all its sub-orgs (a declared read of organizations for the tree).
  countByTypeInOrgTree(input: { rootOrgId: string; type: ProjectType }, options?: TReadOptions): Promise<number>;
  findMembers(templateId: string, options?: TReadOptions): Promise<TProjectTemplateMembers>;
  // Returns the stored row, with the timestamps Postgres set.
  insert(template: ProjectTemplate): Promise<ProjectTemplate>;
  save(template: ProjectTemplate): Promise<ProjectTemplate>;
  // Replaces each member kind given; a kind left out keeps its members.
  replaceMembers(templateId: string, members: TProjectTemplateMemberWrites): Promise<void>;
  // Members go with it (foreign key cascade).
  deleteById(id: string): Promise<ProjectTemplate | null>;
  // Lookups of the org's own users, groups and identities a template names. These tables belong to User Accounts,
  // Access Control and Machine Identities; read here until those domains expose them.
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

// Reads an additional privilege's checks need from tables no domain owns yet (users, identities).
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

export type TProjectManagementEeStores = {
  projectTemplateStore: TProjectTemplateStore;
  locks: TStoreLocks;
};
