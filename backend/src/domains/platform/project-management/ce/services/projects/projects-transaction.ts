import { AccessScope, ProjectMembershipRole, TProjects } from "@app/db/schemas";
import { Actor } from "@app/domains/lib/actor-context";
import { TTransaction } from "@app/domains/lib/transactions";
import { Role, TMembershipService, TRoleInput } from "@app/domains/platform/access-control/ce/module";
import { TEventEmitterService } from "@app/domains/platform/events/ce/module";
import { Project, TNewProjectInput, TProjectsService } from "@app/domains/platform/projects/ce/module";

import { ProjectDeletedEventV1 } from "../helpers/project-events";

export type TProjectTemplateRole = { slug: string; name: string; permissions: unknown[] };

// Role slugs are built-in project roles or slugs of the template's roles.
export type TInitialProjectMember = { actor: Actor; roles: string[] };

export type TCreateProjectInput = {
  project: TNewProjectInput;
  // What a project template copies: its roles as stored (packed) and its members.
  template?: { roles: TProjectTemplateRole[]; members: TInitialProjectMember[] } | null;
  // Made the project's admin. Leave it out when the template already added it with the roles it gives.
  creator?: Actor | null;
};

export type TProjectManagementTransaction = {
  // The project row, the template's roles and members, and the creator's admin membership. The caller holds the
  // project-creation lock and checks the plan's limit first, in the same transaction.
  createProject(input: TCreateProjectInput): Promise<TProjects>;
  // Refuses once the grace period has ended, also when it ended after the caller last looked.
  restoreProject(projectId: string): Promise<TProjects>;
  // The cleanup worker's last step: the project's memberships and row, and ProjectDeletedEventV1 in the same
  // transaction. Null when a concurrent worker already removed it.
  hardDeleteProject(projectId: string): Promise<TProjects | null>;
};

const BUILT_IN_ROLES = new Set<string>(Object.values(ProjectMembershipRole));

export class ProjectManagementTransaction implements TProjectManagementTransaction {
  constructor(
    private readonly projectsService: TProjectsService,
    private readonly membershipService: TMembershipService,
    private readonly eventEmitterService: TEventEmitterService,
    private readonly tx: TTransaction
  ) {}

  async createProject({ project: input, template, creator }: TCreateProjectInput): Promise<TProjects> {
    const projects = this.projectsService.within(this.tx);
    const memberships = this.membershipService.within(this.tx);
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
    return project.toJSON();
  }

  async restoreProject(projectId: string): Promise<TProjects> {
    const restored = await this.projectsService.within(this.tx).restoreProject(projectId, new Date());
    if (!restored) throw Project.gracePeriodElapsed();
    return restored.toJSON();
  }

  async hardDeleteProject(projectId: string): Promise<TProjects | null> {
    const projects = this.projectsService.within(this.tx);
    const memberships = this.membershipService.within(this.tx);
    const project = await projects.findIncludingDeleted(projectId);
    if (!project) return null;
    await memberships.removeAllInScope({ scope: AccessScope.Project, orgId: project.orgId, projectId });
    const deleted = await projects.deleteProject(projectId);
    if (!deleted) return null;
    await this.eventEmitterService
      .within(this.tx)
      .emit([ProjectDeletedEventV1.build({ projectId, orgId: deleted.orgId, type: deleted.type })]);
    return deleted.toJSON();
  }
}
