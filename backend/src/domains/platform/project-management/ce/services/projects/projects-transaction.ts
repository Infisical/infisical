import { AccessScope, ProjectMembershipRole, TProjects } from "@app/db/schemas";
import { Actor } from "@app/domains/lib/actor-context";
import { TTransaction } from "@app/domains/lib/transactions";
import { Role, TMembershipService, TRoleInput } from "@app/domains/platform/access-control/ce/module";
import { TEventEmitterService } from "@app/domains/platform/events/ce/module";
import { Project, TNewProjectInput, TProjectsService } from "@app/domains/platform/projects/ce/module";

import { ProjectDeletedEventV1 } from "../helpers/project-events";

export type TProjectTemplateRole = { slug: string; name: string; permissions: unknown[] };

// Slugs are built-in roles or the template's.
export type TInitialProjectMember = { actor: Actor; roles: string[] };

export type TCreateProjectInput = {
  project: TNewProjectInput;
  // Template roles as stored (packed), plus its members.
  template?: { roles: TProjectTemplateRole[]; members: TInitialProjectMember[] } | null;
  // Becomes the project's admin. Omit when the template already added it.
  creator?: Actor | null;
};

export type TProjectManagementTransaction = {
  // Caller holds the project-creation lock and checks the plan's limit first, in this same tx.
  createProject(input: TCreateProjectInput): Promise<TProjects>;
  // Refuses once the grace period ended, even if it ended after the caller looked.
  restoreProject(projectId: string): Promise<TProjects>;
  // Deletes memberships and the row and emits ProjectDeletedEventV1 in the same tx. Null if another worker won.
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
        // Skips unknown slugs, and members left with no role.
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
