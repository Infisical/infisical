import { AccessScope, ProjectMembershipRole, TProjects } from "@app/db/schemas";
import { TActorContext } from "@app/domains/lib/actor-context";
import { EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";
import { TTransaction } from "@app/domains/lib/transactions";
import { ActorRef, Role, TMembershipService, TRoleInput } from "@app/domains/platform/access-control/ce/module";
import { TEventEmitterService } from "@app/domains/platform/events/ce/module";
import {
  OrgPermissionAdminConsoleAction,
  OrgPermissionSubjects,
  TOrgPermissionService
} from "@app/domains/platform/organizations/ce/module";
import {
  ProjectDeletion,
  ProjectPermissionActions,
  ProjectPermissionSub,
  releasedProjectSlug,
  TDeletedProjectView,
  TNewProjectInput,
  TProjectDeletionTarget,
  TProjectPermissionService,
  TProjectsService
} from "@app/domains/platform/projects/ce/module";

import { projectProductPolicy } from "../../models/project-product-policies";
import { ProjectDeletedEventV1 } from "../helpers/project-events";

export type TDeletedProject = TProjects & { deleteAfter: Date };

export type TProjectTemplateRole = { slug: string; name: string; permissions: unknown[] };

// Role slugs are built-in project roles or slugs of the template's roles.
export type TInitialProjectMember = { actor: ActorRef; roles: string[] };

export type TCreateProjectInput = {
  project: TNewProjectInput;
  // What a project template copies: its roles as stored (packed) and its members.
  template?: { roles: TProjectTemplateRole[]; members: TInitialProjectMember[] } | null;
  // Made the project's admin. Leave it out when the template already added it with the roles it gives.
  creator?: ActorRef | null;
};

const BUILT_IN_ROLES = new Set<string>(Object.values(ProjectMembershipRole));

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
  // The project row, the template's roles and members, and the creator's admin membership. The caller holds the
  // project-creation lock and checks the plan's limit first, in the same transaction.
  createProject(input: TCreateProjectInput): Promise<TProjects>;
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
    private readonly projectsService: TProjectsService,
    private readonly membershipService: TMembershipService,
    private readonly eventEmitterService: TEventEmitterService
  ) {}

  async authorizeDelete({ actor, project }: { actor: TActorContext; project: TProjectDeletionTarget }) {
    const permission = await this.projectPermissionService.getProjectPermission({ actor, projectId: project.id });
    permission.assert({ action: ProjectPermissionActions.Delete, subject: ProjectPermissionSub.Project });
    ProjectDeletion.assertDeletable(project);
    const policy = projectProductPolicy(project.type);
    if (!policy.delete.allowed) throw new RuleViolationError({ message: policy.delete.refusal });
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
      gracePeriod: projectProductPolicy(project.type).gracePeriod,
      deletedBy: { type: actor.principal.type, id: actor.principal.id }
    });
    const deleted = await this.projectsService.softDeleteProject(project.id, changes);
    if (!deleted) throw new EntityNotFoundError({ message: `Project with ID '${project.id}' not found` });
    return { project: deleted, hasGracePeriod };
  }

  async listDeletedProjects({ actor, type }: { actor: TActorContext; type?: string }) {
    await this.assertCanManageDeletedProjects(actor);
    return this.projectsService.listDeletedProjects(actor.org.id, type);
  }

  async findDeletedProject({ actor, projectId }: { actor: TActorContext; projectId: string }) {
    await this.assertCanManageDeletedProjects(actor);
    const project = await this.projectsService.findIncludingDeleted(projectId);
    ProjectDeletion.assertDeletedInOrg(project, { projectId, orgId: actor.org.id });
    return project as TDeletedProject;
  }

  async expireDeletedProject(projectId: string) {
    const expired = await this.projectsService.expireDeletedProject(projectId, {
      slug: releasedProjectSlug(),
      now: new Date()
    });
    if (!expired) throw ProjectDeletion.notFound(projectId);
    return expired;
  }

  within(tx: TTransaction): TProjectLifecycleTransaction {
    const projects = this.projectsService.within(tx);
    const memberships = this.membershipService.within(tx);
    return {
      createProject: async ({ project: input, template, creator }) => {
        const project = await projects.insertProject(input);
        const scope = { scope: AccessScope.Project as const, orgId: project.orgId, projectId: project.id };

        if (template) {
          const roles = await memberships.createRoles(
            template.roles.map((role) => Role.copyStored({ owner: { projectId: project.id }, ...role }))
          );
          const customRoleIds = new Map(roles.map((role) => [role.slug, role.id]));
          for (const member of template.members) {
            // A slug that is neither built in nor one of the template's roles is skipped, as are members left
            // without a role.
            const memberRoles: TRoleInput[] = member.roles
              .filter((slug) => BUILT_IN_ROLES.has(slug) || customRoleIds.has(slug))
              .map((slug) => ({ role: slug, isTemporary: false }));
            if (memberRoles.length) {
              // eslint-disable-next-line no-await-in-loop
              await memberships.addMembers({ scope, actors: [member.actor], roles: memberRoles, customRoleIds });
            }
          }
        }

        if (creator) {
          await memberships.addMembers({
            scope,
            actors: [creator],
            roles: [{ role: ProjectMembershipRole.Admin, isTemporary: false }],
            customRoleIds: new Map()
          });
        }
        return project;
      },
      restoreProject: async (projectId) => {
        const restored = await projects.restoreProject(projectId, new Date());
        if (!restored) throw ProjectDeletion.graceElapsed();
        return restored;
      },
      hardDeleteProject: async (projectId) => {
        const project = await projects.findIncludingDeleted(projectId);
        if (!project) return null;
        await memberships.removeAllInScope({ scope: AccessScope.Project, orgId: project.orgId, projectId });
        const deleted = await projects.deleteProject(projectId);
        if (!deleted) return null;
        await this.eventEmitterService
          .within(tx)
          .emit([ProjectDeletedEventV1.build({ projectId, orgId: deleted.orgId, type: deleted.type })]);
        return deleted;
      }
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
