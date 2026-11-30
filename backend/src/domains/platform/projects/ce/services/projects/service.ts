import { ProjectType, TProjects } from "@app/db/schemas";
import { TReadOptions } from "@app/domains/lib/data-access";
import { EntityNotFoundError } from "@app/domains/lib/errors";
import { TTransaction, TTransactionRunner } from "@app/domains/lib/transactions";
import { TIdentityOwnership } from "@app/domains/platform/organizations/ce/module";

import { Project } from "../../models/project";
import { TSoftDeleteChanges } from "../../models/project-deletion";
import {
  TDeletedProjectView,
  TOrgProjectPage,
  TProjectIdentityStore,
  TProjectLifecycleStore,
  TProjectName,
  TProjectSearch,
  TProjectStore,
  TProjectsStores
} from "../dependencies";
import { ProjectsTransaction, TProjectsTransaction } from "./projects-transaction";

export type TProjectsService = {
  // No membership check, so callers that aren't members can use it. Null when it doesn't exist.
  findProject(projectId: string): Promise<Project | null>;
  // For routes that name the project by slug. Refuses a slug no live project of the org holds.
  getProjectBySlug(input: { orgId: string; slug: string }): Promise<Project>;
  // Names only, for display. Skips projects scheduled for deletion and ids that don't exist.
  findProjectNames(projectIds: string[]): Promise<TProjectName[]>;
  // Includes sub-orgs. Pass readFrom primary right after a commit that changed it.
  countWorkspaces(orgId: string, options?: TReadOptions): Promise<number>;
  countProjectIdentities(projectType: ProjectType, orgId: string | null): Promise<number>;
  countProjectIdentitiesByKind(
    projectType: ProjectType,
    orgId?: string
  ): Promise<{ users: number; identities: number }>;
  getProjectIdentityBreakdown(projectType: ProjectType, orgId?: string): Promise<TIdentityOwnership[]>;
  // Live projects of the org by name, any type, whether or not anyone is a member.
  listOrgProjects(orgId: string, page: { search?: string; limit?: number; offset?: number }): Promise<TOrgProjectPage>;
  // Full rows for the project listings. No access check: the caller picks the ids the actor may see.
  listProjectsByIds(input: {
    projectIds: string[];
    orgIds: string[];
    type?: ProjectType;
    limit?: number;
    offset?: number;
  }): Promise<{ projects: TProjects[]; totalCount: number }>;
  findProjectRow(filter: { projectId: string } | { orgId: string; slug: string }): Promise<TProjects | null>;
  searchProjects(input: TProjectSearch): Promise<{ projects: TProjects[]; totalCount: number }>;
  // The row's deletion state. Each write changes nothing and returns null when the project isn't in the state it
  // starts from, so concurrent writers can't both succeed. Rules are the caller's (Project Management).
  findIncludingDeleted(projectId: string): Promise<TProjects | null>;
  listDeletedProjects(orgId: string, type?: string): Promise<TDeletedProjectView[]>;
  softDeleteProject(projectId: string, changes: TSoftDeleteChanges): Promise<TProjects | null>;
  expireDeletedProject(projectId: string, changes: { slug: string; now: Date }): Promise<TProjects | null>;
  // Joins the caller's transaction: a limit check that must be atomic with the write it guards, and the row writes
  // of project create, restore and hard delete.
  within(tx: TTransaction): TProjectsTransaction;
};

export class ProjectsService implements TProjectsService {
  constructor(
    private readonly projectStore: TProjectStore,
    private readonly projectIdentityStore: TProjectIdentityStore,
    private readonly projectLifecycleStore: TProjectLifecycleStore,
    private readonly transactionRunner: TTransactionRunner<TProjectsStores>
  ) {}

  findProject(projectId: string): Promise<Project | null> {
    return this.projectStore.findById(projectId);
  }

  async getProjectBySlug({ orgId, slug }: { orgId: string; slug: string }): Promise<Project> {
    const project = await this.projectStore.findBySlug(orgId, slug);
    if (!project) throw new EntityNotFoundError({ message: `Project with slug ${slug} not found` });
    return project;
  }

  findProjectNames(projectIds: string[]): Promise<TProjectName[]> {
    return this.projectStore.findProjectNames(projectIds);
  }

  countWorkspaces(orgId: string, options?: TReadOptions): Promise<number> {
    return this.projectStore.countWorkspaces(orgId, options);
  }

  countProjectIdentities(projectType: ProjectType, orgId: string | null) {
    return this.projectIdentityStore.countProjectIdentities(projectType, orgId);
  }

  countProjectIdentitiesByKind(projectType: ProjectType, orgId?: string) {
    return this.projectIdentityStore.countProjectIdentitiesByKind(projectType, orgId);
  }

  getProjectIdentityBreakdown(projectType: ProjectType, orgId?: string) {
    return this.projectIdentityStore.getProjectIdentityOwnershipBreakdown(projectType, orgId);
  }

  listOrgProjects(orgId: string, page: { search?: string; limit?: number; offset?: number }) {
    return this.projectStore.listOrgProjects(orgId, page);
  }

  listProjectsByIds(input: {
    projectIds: string[];
    orgIds: string[];
    type?: ProjectType;
    limit?: number;
    offset?: number;
  }): Promise<{ projects: TProjects[]; totalCount: number }> {
    return this.projectStore.listByIds(input);
  }

  findProjectRow(filter: { projectId: string } | { orgId: string; slug: string }): Promise<TProjects | null> {
    return this.projectStore.findRow(filter);
  }

  searchProjects(input: TProjectSearch): Promise<{ projects: TProjects[]; totalCount: number }> {
    return this.projectStore.search(input);
  }

  findIncludingDeleted(projectId: string) {
    return this.projectLifecycleStore.findIncludingDeleted(projectId);
  }

  listDeletedProjects(orgId: string, type?: string) {
    return this.projectLifecycleStore.listDeleted(orgId, type);
  }

  softDeleteProject(projectId: string, changes: TSoftDeleteChanges) {
    return this.projectLifecycleStore.softDelete(projectId, changes);
  }

  expireDeletedProject(projectId: string, changes: { slug: string; now: Date }) {
    return this.projectLifecycleStore.expire(projectId, changes);
  }

  within(tx: TTransaction): TProjectsTransaction {
    return new ProjectsTransaction(this.transactionRunner.within(tx));
  }
}
