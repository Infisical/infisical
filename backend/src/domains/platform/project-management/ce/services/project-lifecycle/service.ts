import { TProjects } from "@app/db/schemas";
import { TActorContext } from "@app/domains/lib/actor-context";
import { ReadFrom } from "@app/domains/lib/data-access";
import { EntityNotFoundError } from "@app/domains/lib/errors";
import { TTransaction } from "@app/domains/lib/transactions";
import { TMembershipService } from "@app/domains/platform/access-control/ce/module";
import { TEventEmitterService } from "@app/domains/platform/events/ce/module";
import {
  OrgPermissionAdminConsoleAction,
  OrgPermissionSubjects,
  TOrgPermissionService
} from "@app/domains/platform/organizations/ce/module";
import {
  Project,
  ProjectPermissionActions,
  ProjectPermissionSub,
  TDeletedProjectView,
  TProjectPermissionService,
  TProjectsService
} from "@app/domains/platform/projects/ce/module";

import { ProjectProductPolicy } from "../../models/project-product-policies";
import {
  ProjectLifecycleTransaction,
  TCreateProjectInput,
  TInitialProjectMember,
  TProjectLifecycleTransaction,
  TProjectTemplateRole
} from "./project-lifecycle-transaction";

export type { TCreateProjectInput, TInitialProjectMember, TProjectLifecycleTransaction, TProjectTemplateRole };

export type TDeletedProject = TProjects & { deleteAfter: Date };

export type TProjectDeletionTarget = {
  id: string;
  slug: string;
  type: string;
  hasDeleteProtection?: boolean | null;
};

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

export class ProjectLifecycleService implements TProjectLifecycleService {
  constructor(
    private readonly projectPermissionService: TProjectPermissionService,
    private readonly orgPermissionService: TOrgPermissionService,
    private readonly projectsService: TProjectsService,
    private readonly membershipService: TMembershipService,
    private readonly eventEmitterService: TEventEmitterService
  ) {}

  async authorizeDelete({ actor, project }: { actor: TActorContext; project: TProjectDeletionTarget }) {
    const permission = await this.projectPermissionService.getProjectPermission({ actor, projectId: project.id });
    permission.assert({ action: ProjectPermissionActions.Delete, subject: ProjectPermissionSub.Project });
    Project.restore({ ...project, name: project.slug, orgId: actor.org.id }).assertDeletable();
    ProjectProductPolicy.forType(project.type).assertCanDelete();
  }

  async softDelete({
    actor,
    project: target,
    hardDelete
  }: {
    actor: TActorContext;
    project: TProjectDeletionTarget;
    hardDelete: boolean;
  }) {
    const existing = await this.projectsService.findIncludingDeleted(target.id, { readFrom: ReadFrom.Primary });
    if (!existing) throw new EntityNotFoundError({ message: `Project with ID '${target.id}' not found` });
    const { hasGracePeriod } = existing.softDelete({
      hardDelete,
      gracePeriod: ProjectProductPolicy.forType(existing.type).gracePeriod,
      deletedBy: { type: actor.principal.type, id: actor.principal.id }
    });
    const deleted = await this.projectsService.softDeleteProject(existing);
    if (!deleted) throw new EntityNotFoundError({ message: `Project with ID '${target.id}' not found` });
    return { project: deleted.toJSON(), hasGracePeriod };
  }

  async listDeletedProjects({ actor, type }: { actor: TActorContext; type?: string }) {
    await this.assertCanManageDeletedProjects(actor);
    return this.projectsService.listDeletedProjects(actor.org.id, type);
  }

  async findDeletedProject({ actor, projectId }: { actor: TActorContext; projectId: string }) {
    await this.assertCanManageDeletedProjects(actor);
    const project = await this.projectsService.findIncludingDeleted(projectId, { readFrom: ReadFrom.Primary });
    if (!project) throw Project.deletedNotFound(projectId);
    project.assertDeletedInOrg(actor.org.id);
    return project.toJSON() as TDeletedProject;
  }

  async expireDeletedProject(projectId: string) {
    const existing = await this.projectsService.findIncludingDeleted(projectId, { readFrom: ReadFrom.Primary });
    if (!existing) throw Project.deletedNotFound(projectId);
    existing.expire(new Date());
    const expired = await this.projectsService.expireDeletedProject(existing);
    if (!expired) throw Project.deletedNotFound(projectId);
    return expired.toJSON();
  }

  within(tx: TTransaction): TProjectLifecycleTransaction {
    return new ProjectLifecycleTransaction(this.projectsService, this.membershipService, this.eventEmitterService, tx);
  }

  private async assertCanManageDeletedProjects(actor: TActorContext) {
    const permission = await this.orgPermissionService.getOrgPermission({ actor });
    permission.assert({
      action: OrgPermissionAdminConsoleAction.AccessAllProjects,
      subject: OrgPermissionSubjects.AdminConsole
    });
  }
}
