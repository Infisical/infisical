import { TTransactionRunner } from "@app/domains/lib/transactions";

import { Project, TNewProjectInput } from "../../models/project";
import { TProjectsStores } from "../dependencies";

// The project row only, in the caller's transaction. Memberships, template roles and product setup are the caller's
// (Project Management's create and hard delete).
export type TProjectsTransaction = {
  // Same scope as countWorkspaces (sub-orgs included). The lock is held until the caller's tx ends and the count
  // reads on that tx (primary), so concurrent writers checking the same limit queue up and each sees the others' rows.
  lockAndCountWorkspaces(orgId: string): Promise<number>;
  // Refuses a chosen slug another project of the org holds, and fields longer than their columns.
  insertProject(input: TNewProjectInput): Promise<Project>;
  findProject(projectId: string): Promise<Project | null>;
  // Deleted projects too.
  findIncludingDeleted(projectId: string): Promise<Project | null>;
  // Only a deleted project still in its grace period; null otherwise.
  restoreProject(projectId: string, now: Date): Promise<Project | null>;
  // The row and everything its foreign keys cascade to. Null when it is already gone.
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
      // Checked first because a failed insert aborts the transaction. A generated slug carries a random suffix, so
      // only a chosen one is worth the lookup.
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
