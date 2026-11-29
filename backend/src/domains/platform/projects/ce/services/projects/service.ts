import { ProjectType } from "@app/db/schemas";
import { TReadOptions } from "@app/domains/lib/data-access";
import { EntityNotFoundError } from "@app/domains/lib/errors";
import { TTransaction, TTransactionRunner } from "@app/domains/lib/transactions";
import { TMembershipService } from "@app/domains/platform/access-control/ce/module";
import { TIdentityOwnership } from "@app/domains/platform/organizations/ce/module";

import { Project } from "../../models/project";
import { TProjectIdentityStore, TProjectName, TProjectsStores, TProjectStore } from "../dependencies";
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
  // Joins the caller's transaction: a limit check that must be atomic with the write it guards, and project create,
  // whose environments and folders the caller still writes in the same transaction.
  within(tx: TTransaction): TProjectsTransaction;
};

export class ProjectsService implements TProjectsService {
  constructor(
    private readonly projectStore: TProjectStore,
    private readonly projectIdentityStore: TProjectIdentityStore,
    private readonly transactionRunner: TTransactionRunner<TProjectsStores>,
    private readonly membershipService: TMembershipService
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

  within(tx: TTransaction): TProjectsTransaction {
    return new ProjectsTransaction(this.transactionRunner.within(tx), this.membershipService.within(tx));
  }
}
