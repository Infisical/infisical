import { AccessScope, ProjectMembershipRole, TProjects } from "@app/db/schemas";
import { TTransactionRunner } from "@app/domains/lib/transactions";
import { ActorRef, Role, TMembershipsTransaction, TRoleInput } from "@app/domains/platform/access-control/ce/module";

import { NewProject, TNewProjectInput } from "../../models/new-project";
import { ProjectDeletion } from "../../models/project-deletion";
import { TProjectsStores } from "../dependencies";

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

// Lock is held until the caller's tx ends and the count reads on that tx (primary), so concurrent writers checking
// the same limit queue up and each sees the others' rows.
export type TProjectsTransaction = {
  // Same scope as countWorkspaces (sub-orgs included).
  lockAndCountWorkspaces(orgId: string): Promise<number>;
  // The project row, the template's roles and members, and the creator's admin membership. The caller holds the
  // project-creation lock and checks the plan's limit first, in the same transaction.
  createProject(input: TCreateProjectInput): Promise<TProjects>;
};

const CountLocks = {
  workspaces: (orgId: string) => `org-workspace-count:${orgId}`
};

const BUILT_IN_ROLES = new Set<string>(Object.values(ProjectMembershipRole));

export class ProjectsTransaction implements TProjectsTransaction {
  constructor(
    private readonly transactionRunner: TTransactionRunner<TProjectsStores>,
    private readonly memberships: TMembershipsTransaction
  ) {}

  lockAndCountWorkspaces(orgId: string): Promise<number> {
    return this.transactionRunner.run(async ({ stores }) => {
      await stores.locks.acquire(CountLocks.workspaces(orgId));
      return stores.projectStore.countWorkspaces(orgId);
    });
  }

  createProject({ project: input, template, creator }: TCreateProjectInput): Promise<TProjects> {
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
      const project = await stores.projectStore.insert(newProject);
      const scope = { scope: AccessScope.Project as const, orgId: project.orgId, projectId: project.id };

      if (template) {
        const roles = await this.memberships.createRoles(
          template.roles.map((role) => Role.copyStored({ owner: { projectId: project.id }, ...role }))
        );
        const customRoleIds = new Map(roles.map((role) => [role.slug, role.id]));
        for (const member of template.members) {
          // A slug that is neither built in nor one of the template's roles is skipped, as are members left without
          // a role.
          const memberRoles: TRoleInput[] = member.roles
            .filter((slug) => BUILT_IN_ROLES.has(slug) || customRoleIds.has(slug))
            .map((slug) => ({ role: slug, isTemporary: false }));
          if (memberRoles.length) {
            // eslint-disable-next-line no-await-in-loop
            await this.memberships.addMembers({ scope, actors: [member.actor], roles: memberRoles, customRoleIds });
          }
        }
      }

      if (creator) {
        await this.memberships.addMembers({
          scope,
          actors: [creator],
          roles: [{ role: ProjectMembershipRole.Admin, isTemporary: false }],
          customRoleIds: new Map()
        });
      }
      return project;
    });
  }
}
