/* eslint-disable class-methods-use-this */
import { Project, TProjectRecord } from "../models/project";
import { TProjectsService } from "../services/projects/service";

// Counts are 0 until a test sets one or replaces a method.
export class FakeProjectsService implements TProjectsService {
  workspaces = 0;

  // An id missing here means the project doesn't exist.
  readonly rows = new Map<string, TProjectRecord>();

  findProject: TProjectsService["findProject"] = async (projectId) => {
    const row = this.rows.get(projectId);
    return row ? Project.restore(row) : null;
  };

  getProjectBySlug: TProjectsService["getProjectBySlug"] = async ({ orgId, slug }) => {
    const row = [...this.rows.values()].find((project) => project.orgId === orgId && project.slug === slug);
    if (!row) throw new Error(`Project with slug ${slug} not found`);
    return Project.restore(row);
  };

  findProjectNames: TProjectsService["findProjectNames"] = async (projectIds) =>
    projectIds.flatMap((id) => {
      const row = this.rows.get(id);
      return row ? [{ id: row.id, name: row.name, orgId: row.orgId }] : [];
    });

  countWorkspaces: TProjectsService["countWorkspaces"] = async () => this.workspaces;

  countProjectIdentities = async () => 0;

  countProjectIdentitiesByKind = async () => ({ users: 0, identities: 0 });

  getProjectIdentityBreakdown: TProjectsService["getProjectIdentityBreakdown"] = async () => [];

  listOrgProjects: TProjectsService["listOrgProjects"] = async () => ({ projects: [], count: 0 });

  listProjectsByIds: TProjectsService["listProjectsByIds"] = async () => ({ projects: [], totalCount: 0 });

  findProjectRow: TProjectsService["findProjectRow"] = async () => null;

  searchProjects: TProjectsService["searchProjects"] = async () => ({ projects: [], totalCount: 0 });

  findIncludingDeleted = async () => null;

  listDeletedProjects: TProjectsService["listDeletedProjects"] = async () => [];

  softDeleteProject = async () => null;

  expireDeletedProject = async () => null;

  within = () => ({
    lockAndCountWorkspaces: (orgId: string) => this.countWorkspaces(orgId),
    insertProject: async (): Promise<never> => {
      throw new Error("FakeProjectsService doesn't create projects");
    },
    findProject: (projectId: string) => this.findProject(projectId),
    findIncludingDeleted: async () => null,
    restoreProject: async () => null,
    deleteProject: async () => null
  });
}
