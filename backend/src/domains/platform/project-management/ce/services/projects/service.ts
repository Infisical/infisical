import { ProjectType, TProjects } from "@app/db/schemas";
import { Actor, TActorContext, TPrincipalActor } from "@app/domains/lib/actor-context";
import { ReadFrom } from "@app/domains/lib/data-access";
import { EntityNotFoundError } from "@app/domains/lib/errors";
import { TTransaction } from "@app/domains/lib/transactions";
import { TMembershipService, TRoleService } from "@app/domains/platform/access-control/ce/module";
import { TEventEmitterService } from "@app/domains/platform/events/ce/module";
import {
  OrgPermissionAdminConsoleAction,
  OrgPermissionMemberActions,
  OrgPermissionSubjects,
  TOrganizationsService,
  TOrgPermissionService
} from "@app/domains/platform/organizations/ce/module";
import {
  getPredefinedProjectRoles,
  Project,
  ProjectPermissionActions,
  ProjectPermissionSub,
  TDeletedProjectView,
  TProjectPermissionService,
  TProjectSearchSort,
  TProjectsService
} from "@app/domains/platform/projects/ce/module";
import {
  TDeletedEnvironment,
  TEnvironmentSummary,
  TSecretsEnvironmentService,
  TSecretsPermissionService
} from "@app/domains/secrets-manager/secrets/ce/module";
import { ActorType } from "@app/lib/auth/actor-types";

import { ProjectProductPolicy } from "../../models/project-product-policies";
import {
  ProjectManagementTransaction,
  TCreateProjectInput,
  TInitialProjectMember,
  TProjectManagementTransaction,
  TProjectTemplateRole
} from "./projects-transaction";

export type { TCreateProjectInput, TInitialProjectMember, TProjectManagementTransaction, TProjectTemplateRole };

export type TDeletedProject = TProjects & { deleteAfter: Date };

export type TProjectListingRole = {
  id: string;
  name: string;
  description?: string | null;
  slug: string;
  permissions?: unknown;
  createdAt: Date;
  updatedAt: Date;
  projectId: string;
  version?: number;
};

export type TProjectListing = TProjects & {
  _id: string;
  organization: string;
  environments: TEnvironmentSummary[];
  deletedEnvironments: TDeletedEnvironment[];
  roles?: TProjectListingRole[];
};

export type TProjectDetails = TProjects & {
  _id: string;
  environments: TEnvironmentSummary[];
  deletedEnvironments: TDeletedEnvironment[];
};

export type TProjectSearchResult = TProjects & { isMember: boolean; isDirectMember: boolean };

export type TListProjectsInput = {
  actor: TActorContext;
  includeRoles: boolean;
  type?: ProjectType;
  limit?: number;
  offset?: number;
};

export type TSearchProjectsInput = {
  actor: TActorContext;
  name?: string;
  type?: ProjectType;
  projectIds?: string[];
  orderBy?: TProjectSearchSort;
  orderDirection?: "asc" | "desc";
  limit?: number;
  offset?: number;
};

export type TProjectFilter = { projectId: string } | { orgId: string; slug: string };

export type TProjectDeletionTarget = {
  id: string;
  slug: string;
  type: string;
  hasDeleteProtection?: boolean | null;
};

// The project admin use cases: creating, deleting, restoring and expiring a project, and the project listings and reads.
// What a delete or restore also does to other domains' rows (secret caches, honey tokens, dynamic secret leases, plan
// limits on syncs) and the cross-pod delete lock stay with the caller, which calls these in order around them.
export type TProjectManagementService = {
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

  // The projects the actor is a member of, directly or through a group, in its org.
  listProjects(input: TListProjectsInput): Promise<{ projects: TProjectListing[]; totalCount: number }>;
  // Refuses a project the actor can't access.
  getProject(input: { actor: TActorContext; filter: TProjectFilter }): Promise<TProjectDetails>;
  // Every live project of the org, flagged by whether the actor is a member.
  searchProjects(input: TSearchProjectsInput): Promise<{ projects: TProjectSearchResult[]; totalCount: number }>;
  // The user's projects in its org and in the sub-orgs where its membership is accepted and active.
  listAccessibleWithSubOrgs(input: {
    userId: string;
    orgId: string;
  }): Promise<Pick<TProjects, "id" | "orgId" | "name" | "slug" | "type">[]>;
  within(tx: TTransaction): TProjectManagementTransaction;
};

// A service token or anything else lists as the user it acts for, as the listings always have.
const memberOf = (actor: TActorContext): TPrincipalActor =>
  actor.principal.type === ActorType.IDENTITY ? Actor.identity(actor.principal.id) : Actor.user(actor.principal.id);

export class ProjectManagementService implements TProjectManagementService {
  constructor(
    private readonly projectPermissionService: TProjectPermissionService,
    private readonly orgPermissionService: TOrgPermissionService,
    private readonly projectsService: TProjectsService,
    private readonly membershipService: TMembershipService,
    private readonly eventEmitterService: TEventEmitterService,
    private readonly organizationsService: TOrganizationsService,
    private readonly roleService: TRoleService,
    private readonly secretsEnvironmentService: TSecretsEnvironmentService,
    // Service tokens only: their access comes from the token's scopes, which Secrets reads.
    private readonly secretsPermissionService: TSecretsPermissionService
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

  within(tx: TTransaction): TProjectManagementTransaction {
    return new ProjectManagementTransaction(this.projectsService, this.membershipService, this.eventEmitterService, tx);
  }

  async listProjects({ actor, includeRoles, type, limit, offset = 0 }: TListProjectsInput) {
    const { projectIds, totalCount } = await this.membershipService.pageReachableProjects({
      actor: memberOf(actor),
      orgIds: [actor.org.id],
      type,
      limit,
      offset
    });
    const { projects: found } = await this.projectsService.listProjectsByIds({ projectIds, orgIds: [actor.org.id] });
    const environments = await this.secretsEnvironmentService.findLiveEnvironments(found.map(({ id }) => id));
    const projects: TProjectListing[] = found.map((project) => {
      const row = project.toJSON();
      return {
        ...row,
        _id: row.id,
        organization: row.orgId,
        environments: environments.get(row.id) ?? [],
        deletedEnvironments: []
      };
    });
    if (!includeRoles) return { projects, totalCount };

    // includeRoles is for org admins inviting users, so they get every project's roles in one call.
    const permission = await this.orgPermissionService.getOrgPermission({ actor });
    permission.assert({ action: OrgPermissionMemberActions.Create, subject: OrgPermissionSubjects.Member });
    const customRoles = await this.roleService.listProjectRoles(projects.map(({ id }) => id));
    const rolesByProject = new Map<string, TProjectListingRole[]>();
    customRoles.forEach((role) => {
      const record = role.toJSON();
      if (!record.projectId) return;
      const listed = rolesByProject.get(record.projectId) ?? [];
      listed.push({ ...record, projectId: record.projectId });
      rolesByProject.set(record.projectId, listed);
    });
    const withRoles = projects.map((project) => ({
      ...project,
      roles: [
        ...(rolesByProject.get(project.id) ?? []),
        ...getPredefinedProjectRoles({ projectId: project.id, projectType: project.type as ProjectType })
      ]
    }));
    return { projects: withRoles, totalCount };
  }

  async getProject({ actor, filter }: { actor: TActorContext; filter: TProjectFilter }) {
    const project =
      "projectId" in filter
        ? await this.projectsService.findProject(filter.projectId)
        : await this.projectsService.findProjectBySlug(filter);
    if (!project) {
      throw new EntityNotFoundError({
        message:
          "projectId" in filter
            ? `Project with ID '${filter.projectId}' not found`
            : `Project with slug '${filter.slug}' not found`
      });
    }
    if (actor.principal.type === ActorType.SERVICE) {
      await this.secretsPermissionService.getProjectPermissionWithFolderGrants({ actor, projectId: project.id });
    } else {
      await this.projectPermissionService.getProjectAccess({ actor, projectId: project.id });
    }
    const [environments, deletedEnvironments] = await Promise.all([
      this.secretsEnvironmentService.findLiveEnvironments([project.id]),
      this.secretsEnvironmentService.findDeletedEnvironments(project.id)
    ]);
    return {
      ...project.toJSON(),
      _id: project.id,
      environments: environments.get(project.id) ?? [],
      deletedEnvironments
    };
  }

  async searchProjects({
    actor,
    name,
    type,
    projectIds,
    orderBy = "name",
    orderDirection = "asc",
    limit = 20,
    offset = 0
  }: TSearchProjectsInput) {
    // Any member of the org may search it.
    await this.orgPermissionService.getOrgPermission({ actor });
    const { projects, totalCount } = await this.projectsService.searchProjects({
      orgId: actor.org.id,
      member: memberOf(actor),
      name,
      type,
      projectIds,
      sortBy: orderBy,
      sortDir: orderDirection,
      limit,
      offset
    });
    return {
      projects: projects.map(({ project, isMember, isDirectMember }) => ({
        ...project.toJSON(),
        isMember,
        isDirectMember
      })),
      totalCount
    };
  }

  async listAccessibleWithSubOrgs({ userId, orgId }: { userId: string; orgId: string }) {
    const organizations = await this.organizationsService.listUserOrganizationsWithSubOrgs(userId);
    const subOrgIds = (organizations.find((organization) => organization.id === orgId)?.subOrganizations ?? []).map(
      ({ id }) => id
    );
    const user: TPrincipalActor = Actor.user(userId);
    const activeSubOrgs = await this.membershipService.findOrgsWithActiveMembership({ actor: user, orgIds: subOrgIds });
    const orgIds = [orgId, ...subOrgIds.filter((id) => activeSubOrgs.has(id))];
    const { projectIds } = await this.membershipService.pageReachableProjects({ actor: user, orgIds });
    const { projects } = await this.projectsService.listProjectsByIds({ projectIds, orgIds });
    return projects.map(({ id, orgId: projectOrgId, name, slug, type }) => ({
      id,
      orgId: projectOrgId,
      name,
      slug,
      type
    }));
  }

  private async assertCanManageDeletedProjects(actor: TActorContext) {
    const permission = await this.orgPermissionService.getOrgPermission({ actor });
    permission.assert({
      action: OrgPermissionAdminConsoleAction.AccessAllProjects,
      subject: OrgPermissionSubjects.AdminConsole
    });
  }
}
