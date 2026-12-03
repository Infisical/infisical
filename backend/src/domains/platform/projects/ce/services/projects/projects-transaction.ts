import { TTransactionRunner } from "@app/domains/lib/transactions";

import { Project, TNewProjectInput } from "../../models/project";
import { TProjectsStores } from "../dependencies";

// Only the project row, in the caller's tx. Memberships, template roles and product setup are Project Management's.
export type TProjectsTransaction = {
  // Same scope as countWorkspaces (sub-orgs included). Holds the lock until the caller's tx ends and counts on that tx
  // (primary), so concurrent limit checks queue up and see each other's rows.
  lockAndCountWorkspaces(orgId: string): Promise<number>;
  // Refuses a chosen slug the org already uses and fields too long for their columns.
  insertProject(input: TNewProjectInput): Promise<Project>;
  findProject(projectId: string): Promise<Project | null>;
  // Deleted projects too.
  findIncludingDeleted(projectId: string): Promise<Project | null>;
  // Null unless it's deleted and still in its grace period.
  restoreProject(projectId: string, now: Date): Promise<Project | null>;
  // Foreign keys cascade the rest. Null when already gone.
  deleteProject(projectId: string): Promise<Project | null>;
};

const CountLocks = {
  workspaces: (orgId: string) => `org-workspace-count:${orgId}`
};

export class ProjectsTransaction implements TProjectsTransaction {
  constructor(private readonly transactionRunner: TTransactionRunner<TProjectsStores>) {}

  lockAndCountWorkspaces(orgId: string): Promise<number> {
    return this.transactionRunner.run(async ({ stores }) => {
      await stores.locks.acquire(CountLocks.workspaces(orgId));
      return stores.projectStore.countWorkspaces(orgId);
    });
  }

  insertProject(input: TNewProjectInput): Promise<Project> {
    return this.transactionRunner.run(async ({ stores }) => {
      const project = Project.create(input);
      // Check first: a failed insert aborts the tx. Generated slugs get a random suffix, so only chosen ones need it.
      if (project.hasChosenSlug) {
        Project.assertSlugFree(project.slug, await stores.projectStore.findSlugHolder(project.orgId, project.slug));
      }
      return stores.projectStore.insert(project);
    });
  }

  findProject(projectId: string): Promise<Project | null> {
    return this.transactionRunner.run(({ stores }) => stores.projectStore.findById(projectId));
  }

  findIncludingDeleted(projectId: string): Promise<Project | null> {
    return this.transactionRunner.run(({ stores }) => stores.projectStore.findIncludingDeleted(projectId));
  }

  restoreProject(projectId: string, now: Date): Promise<Project | null> {
    return this.transactionRunner.run(({ stores }) => stores.projectStore.restore(projectId, now));
  }

  deleteProject(projectId: string): Promise<Project | null> {
    return this.transactionRunner.run(({ stores }) => stores.projectStore.deleteById(projectId));
  }
}
