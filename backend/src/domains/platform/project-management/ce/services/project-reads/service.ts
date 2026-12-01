import { ProjectType, TProjects } from "@app/db/schemas";
import { TActorContext } from "@app/domains/lib/actor-context";
import { EntityNotFoundError } from "@app/domains/lib/errors";
import { TGrantActor, TMembershipService, TRoleService } from "@app/domains/platform/access-control/ce/module";
import {
  OrgPermissionMemberActions,
  OrgPermissionSubjects,
  TOrganizationsService,
  TOrgPermissionService
} from "@app/domains/platform/organizations/ce/module";
import {
  getPredefinedProjectRoles,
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

export type TProjectReadsService = {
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
};

// A service token or anything else lists as the user it acts for, as the listings always have.
const memberOf = (actor: TActorContext): TGrantActor => ({
  type: actor.principal.type === ActorType.IDENTITY ? ActorType.IDENTITY : ActorType.USER,
  id: actor.principal.id
});

export class ProjectReadsService implements TProjectReadsService {
  constructor(
    private readonly projectsService: TProjectsService,
    private readonly membershipService: TMembershipService,
    private readonly orgPermissionService: TOrgPermissionService,
    private readonly organizationsService: TOrganizationsService,
    private readonly projectPermissionService: TProjectPermissionService,
    private readonly roleService: TRoleService,
    private readonly secretsEnvironmentService: TSecretsEnvironmentService,
    // Service tokens only: their access comes from the token's scopes, which Secrets reads.
    private readonly secretsPermissionService: TSecretsPermissionService
  ) {}

  async listProjects({ actor, includeRoles, type, limit, offset = 0 }: TListProjectsInput) {
    const reachable = await this.membershipService.findReachableProjects(memberOf(actor));
    const { projects: found, totalCount } = await this.projectsService.listProjectsByIds({
      projectIds: reachable.map(({ projectId }) => projectId),
      orgIds: [actor.org.id],
      type,
      limit,
      offset
    });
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
    const withRoles = projects.map((project) => ({
      ...project,
      roles: [
        ...customRoles
          .filter((role) => role.toJSON().projectId === project.id)
          .map((role): TProjectListingRole => ({ ...role.toJSON(), projectId: project.id })),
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
    const reachable = await this.membershipService.findReachableProjects(memberOf(actor));
    const member = new Set(reachable.map(({ projectId }) => projectId));
    const direct = new Set(reachable.filter(({ isDirect }) => isDirect).map(({ projectId }) => projectId));
    const { projects, totalCount } = await this.projectsService.searchProjects({
      orgId: actor.org.id,
      name,
      type,
      projectIds,
      sortBy: orderBy,
      sortDir: orderDirection,
      limit,
      offset
    });
    return {
      projects: projects.map((project) => ({
        ...project.toJSON(),
        isMember: member.has(project.id),
        isDirectMember: direct.has(project.id)
      })),
      totalCount
    };
  }

  async listAccessibleWithSubOrgs({ userId, orgId }: { userId: string; orgId: string }) {
    const organizations = await this.organizationsService.listUserOrganizationsWithSubOrgs(userId);
    const subOrgIds = (organizations.find((organization) => organization.id === orgId)?.subOrganizations ?? []).map(
      ({ id }) => id
    );
    const user: TGrantActor = { type: ActorType.USER, id: userId };
    const activeSubOrgs = await this.membershipService.findOrgsWithActiveMembership({ actor: user, orgIds: subOrgIds });
    const reachable = await this.membershipService.findReachableProjects(user);
    const { projects } = await this.projectsService.listProjectsByIds({
      projectIds: reachable.map(({ projectId }) => projectId),
      orgIds: [orgId, ...subOrgIds.filter((id) => activeSubOrgs.has(id))]
    });
    return projects.map(({ id, orgId: projectOrgId, name, slug, type }) => ({
      id,
      orgId: projectOrgId,
      name,
      slug,
      type
    }));
  }
}
