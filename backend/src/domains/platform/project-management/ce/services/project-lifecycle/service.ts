import { AccessScope, TProjects } from "@app/db/schemas";
import { TActorContext } from "@app/domains/lib/actor-context";
import { EntityNotFoundError } from "@app/domains/lib/errors";
import { TTransaction, TTransactionRunner } from "@app/domains/lib/transactions";
import { TMembershipService } from "@app/domains/platform/access-control/ce/module";
import { TEventEmitterService } from "@app/domains/platform/events/ce/module";
import {
  OrgPermissionAdminConsoleAction,
  OrgPermissionSubjects,
  TOrgPermissionService
} from "@app/domains/platform/organizations/ce/module";

import { ProjectPermissionActions, ProjectPermissionSub } from "../../models/permissions/project-permission-set";
import { ProjectDeletion, releasedProjectSlug, TProjectDeletionTarget } from "../../models/project-deletion";
import { TDeletedProjectView, TProjectLifecycleStore, TProjectsStores } from "../dependencies";
import { ProjectDeletedEventV1 } from "../helpers/project-events";
import { TProjectPermissionService } from "../project-permission/service";

export type TDeletedProject = TProjects & { deleteAfter: Date };

// Deleting, restoring and expiring a project's row. What a delete or restore also does to other domains' rows (secret
// caches, honey tokens, dynamic secret leases, plan limits on syncs) and the cross-pod delete lock stay with the
// caller, which calls these in order around them.
export type TProjectLifecycleService = {
  // The project's Delete permission, then the rules that refuse any delete. Call before anything else happens.
  authorizeDelete(input: { actor: TActorContext; project: TProjectDeletionTarget }): Promise<void>;
  softDelete(input: {
    actor: TActorContext;
    project: TProjectDeletionTarget;
    hardDelete: boolean;
  }): Promise<{ project: TProjects; hasGracePeriod: boolean }>;
  listDeletedProjects(input: { actor: TActorContext; type?: string }): Promise<TDeletedProjectView[]>;
  // A deleted project of the actor's org, for an org admin: it can't be reached through project permissions.
  findDeletedProject(input: { actor: TActorContext; projectId: string }): Promise<TDeletedProject>;
  // Ends the grace period so the cleanup worker removes it, and frees the slug at once.
  expireDeletedProject(projectId: string): Promise<TProjects>;
  within(tx: TTransaction): TProjectLifecycleTransaction;
};

export type TProjectLifecycleTransaction = {
  // Refuses once the grace period has ended, also when it ended after the caller last looked.
  restoreProject(projectId: string): Promise<TProjects>;
  // The cleanup worker's last step: the project's memberships and row, and ProjectDeletedEventV1 in the same
  // transaction. Null when a concurrent worker already removed it.
  hardDeleteProject(projectId: string): Promise<TProjects | null>;
};

export class ProjectLifecycleService implements TProjectLifecycleService {
  constructor(
    private readonly projectPermissionService: TProjectPermissionService,
    private readonly orgPermissionService: TOrgPermissionService,
    private readonly projectLifecycleStore: TProjectLifecycleStore,
    private readonly transactionRunner: TTransactionRunner<TProjectsStores>,
    private readonly membershipService: TMembershipService,
    private readonly eventEmitterService: TEventEmitterService
  ) {}

  async authorizeDelete({ actor, project }: { actor: TActorContext; project: TProjectDeletionTarget }) {
    const permission = await this.projectPermissionService.getProjectPermission({ actor, projectId: project.id });
    permission.assert({ action: ProjectPermissionActions.Delete, subject: ProjectPermissionSub.Project });
    ProjectDeletion.assertDeletable(project);
  }

  async softDelete({
    actor,
    project,
    hardDelete
  }: {
    actor: TActorContext;
    project: TProjectDeletionTarget;
    hardDelete: boolean;
  }) {
    const { changes, hasGracePeriod } = ProjectDeletion.plan(project, {
      hardDelete,
      deletedBy: { type: actor.principal.type, id: actor.principal.id }
    });
    const deleted = await this.projectLifecycleStore.softDelete(project.id, changes);
    if (!deleted) throw new EntityNotFoundError({ message: `Project with ID '${project.id}' not found` });
    return { project: deleted, hasGracePeriod };
  }

  async listDeletedProjects({ actor, type }: { actor: TActorContext; type?: string }) {
    await this.assertCanManageDeletedProjects(actor);
    return this.projectLifecycleStore.listDeleted(actor.org.id, type);
  }

  async findDeletedProject({ actor, projectId }: { actor: TActorContext; projectId: string }) {
    await this.assertCanManageDeletedProjects(actor);
    const project = await this.projectLifecycleStore.findIncludingDeleted(projectId);
    ProjectDeletion.assertDeletedInOrg(project, { projectId, orgId: actor.org.id });
    return project as TDeletedProject;
  }

  async expireDeletedProject(projectId: string) {
    const expired = await this.projectLifecycleStore.expire(projectId, {
      slug: releasedProjectSlug(),
      now: new Date()
    });
    if (!expired) throw ProjectDeletion.notFound(projectId);
    return expired;
  }

  within(tx: TTransaction): TProjectLifecycleTransaction {
    const runner = this.transactionRunner.within(tx);
    return {
      restoreProject: (projectId) =>
        runner.run(async ({ stores }) => {
          const restored = await stores.projectLifecycleStore.restore(projectId, new Date());
          if (!restored) throw ProjectDeletion.graceElapsed();
          return restored;
        }),
      hardDeleteProject: (projectId) =>
        runner.run(async ({ stores }) => {
          const project = await stores.projectLifecycleStore.findIncludingDeleted(projectId);
          if (!project) return null;
          await this.membershipService
            .within(tx)
            .removeAllInScope({ scope: AccessScope.Project, orgId: project.orgId, projectId });
          const deleted = await stores.projectLifecycleStore.deleteById(projectId);
          if (!deleted) return null;
          await this.eventEmitterService
            .within(tx)
            .emit([ProjectDeletedEventV1.build({ projectId, orgId: deleted.orgId, type: deleted.type })]);
          return deleted;
        })
    };
  }

  private async assertCanManageDeletedProjects(actor: TActorContext) {
    const permission = await this.orgPermissionService.getOrgPermission({ actor });
    permission.assert({
      action: OrgPermissionAdminConsoleAction.AccessAllProjects,
      subject: OrgPermissionSubjects.AdminConsole
    });
  }
}
