import { TProjects } from "@app/db/schemas";
import { TTransactionRunner } from "@app/domains/lib/transactions";

import { NewProject, TNewProjectInput } from "../../models/new-project";
import { Project } from "../../models/project";
import { ProjectDeletion } from "../../models/project-deletion";
import { TProjectsStores } from "../dependencies";

// The project row only, in the caller's transaction. Memberships, template roles and product setup are the caller's
// (Project Management's create and hard delete).
export type TProjectsTransaction = {
  // Same scope as countWorkspaces (sub-orgs included). The lock is held until the caller's tx ends and the count
  // reads on that tx (primary), so concurrent writers checking the same limit queue up and each sees the others' rows.
  lockAndCountWorkspaces(orgId: string): Promise<number>;
  // Refuses a chosen slug another project of the org holds, and fields longer than their columns.
  insertProject(input: TNewProjectInput): Promise<TProjects>;
  findProject(projectId: string): Promise<Project | null>;
  // Deleted projects too.
  findIncludingDeleted(projectId: string): Promise<TProjects | null>;
  // Only a deleted project still in its grace period; null otherwise.
  restoreProject(projectId: string, now: Date): Promise<TProjects | null>;
  // The row and everything its foreign keys cascade to. Null when it is already gone.
  deleteProject(projectId: string): Promise<TProjects | null>;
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

  insertProject(input: TNewProjectInput): Promise<TProjects> {
    return this.transactionRunner.run(async ({ stores }) => {
      const newProject = NewProject.create(input);
      // Checked first because a failed insert aborts the transaction. A generated slug carries a random suffix, so
      // only a chosen one is worth the lookup.
      if (newProject.hasChosenSlug) {
        ProjectDeletion.assertSlugFree(
          newProject.slug,
          await stores.projectStore.findSlugHolder(newProject.orgId, newProject.slug)
        );
      }
      return stores.projectStore.insert(newProject);
    });
  }

  findProject(projectId: string): Promise<Project | null> {
    return this.transactionRunner.run(({ stores }) => stores.projectStore.findById(projectId));
  }

  findIncludingDeleted(projectId: string): Promise<TProjects | null> {
    return this.transactionRunner.run(({ stores }) => stores.projectLifecycleStore.findIncludingDeleted(projectId));
  }

  restoreProject(projectId: string, now: Date): Promise<TProjects | null> {
    return this.transactionRunner.run(({ stores }) => stores.projectLifecycleStore.restore(projectId, now));
  }

  deleteProject(projectId: string): Promise<TProjects | null> {
    return this.transactionRunner.run(({ stores }) => stores.projectLifecycleStore.deleteById(projectId));
  }
}
