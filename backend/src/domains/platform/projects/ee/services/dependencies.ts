import { ProjectType } from "@app/db/schemas";
import type { TActorContext } from "@app/domains/lib/actor-context";
import { TReadOptions } from "@app/domains/lib/data-access";
import { TStoreLocks } from "@app/domains/lib/transactions";
import type { ProjectPermission } from "@app/domains/platform/projects/ce/module";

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
  findOrgUserMemberships(input: {
    orgId: string;
    usernames: string[];
  }): Promise<{ membershipId: string; username: string }[]>;
  findOrgGroups(input: { orgId: string; slugs: string[] }): Promise<{ id: string; slug: string }[]>;
  findOrgIdentities(input: { orgId: string; identityIds: string[] }): Promise<{ id: string }[]>;
};

// The project permission Secrets resolves, folder grants included: what an additional privilege is checked against.
// Secrets is built after Projects, so it registers this from createDomains (ProjectsEeModule.registerFolderGrantPermissions).
export type TProjectFolderGrantPermissions = {
  getProjectPermissionWithFolderGrants(input: { actor: TActorContext; projectId: string }): Promise<ProjectPermission>;
};

export type TPrivilegeProject = { id: string; orgId: string; name: string; allowsAdditionalPrivileges: boolean };

// Reads an additional privilege's checks need from tables no domain owns yet (projects, users, identities).
export type TProjectPrivilegeLookupStore = {
  findProject(projectId: string, options?: TReadOptions): Promise<TPrivilegeProject | null>;
  findProjectBySlug(input: { orgId: string; slug: string }, options?: TReadOptions): Promise<TPrivilegeProject | null>;
  findUser(
    userId: string,
    options?: TReadOptions
  ): Promise<{ username: string; email: string | null; superAdmin: boolean } | null>;
  findIdentity(identityId: string, options?: TReadOptions): Promise<{ name: string } | null>;
};

export type TProjectTemplateStores = {
  projectTemplateStore: TProjectTemplateStore;
  locks: TStoreLocks;
};
