import { ProjectType } from "@app/db/schemas";
import { TReadOptions } from "@app/domains/lib/data-access";
import { TStoreLocks } from "@app/domains/lib/transactions";
import type { TIdentityService } from "@app/domains/platform/machine-identities/ce/module";

import { ProjectTemplate, TProjectTemplateMembers } from "../models/project-template";

export type TProjectTemplateMemberWrites = {
  users?: { membershipId: string; roles: string[] }[];
  groups?: { groupId: string; roles: string[] }[];
  identities?: { identityId: string; roles: string[] }[];
};

export type TProjectTemplateStore = {
  findById(id: string, options?: TReadOptions): Promise<ProjectTemplate | null>;
  findByName(input: { orgId: string; name: string }, options?: TReadOptions): Promise<ProjectTemplate | null>;
  // Counts v2 templates too, which share the table and the org's list of names.
  isNameTaken(input: { orgId: string; name: string }, options?: TReadOptions): Promise<boolean>;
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

// Declared read of users, which User Accounts doesn't expose yet.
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
};

export type TPrivilegeIdentityReader = Pick<TIdentityService, "findById">;

export type TProjectManagementEeStores = {
  projectTemplateStore: TProjectTemplateStore;
  locks: TStoreLocks;
};
