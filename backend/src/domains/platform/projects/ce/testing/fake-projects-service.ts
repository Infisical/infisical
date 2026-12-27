/* eslint-disable class-methods-use-this */
import { EntityNotFoundError } from "@app/domains/lib/errors";

import { Project, TProjectRestoreInput } from "../models/project";
import { TProjectsService } from "../services/projects/service";

// Counts are 0 until a test sets one or replaces a method.
export class FakeProjectsService implements TProjectsService {
  workspaces = 0;

  // An id missing here means the project doesn't exist.
  readonly rows = new Map<string, TProjectRestoreInput>();

  findProject: TProjectsService["findProject"] = async (projectId) => {
    const row = this.rows.get(projectId);
    return row && !row.deleteAfter ? Project.restore(row) : null;
  };

  getProjectBySlug: TProjectsService["getProjectBySlug"] = async ({ orgId, slug }) => {
    const row = [...this.rows.values()].find(
      (project) => project.orgId === orgId && project.slug === slug && !project.deleteAfter
    );
    if (!row) throw new EntityNotFoundError({ message: `Project with slug ${slug} not found` });
    return Project.restore(row);
  };

  findProjectBySlug: TProjectsService["findProjectBySlug"] = async ({ orgId, slug }) => {
    const row = [...this.rows.values()].find(
      (project) => project.orgId === orgId && project.slug === slug && !project.deleteAfter
    );
    return row ? Project.restore(row) : null;
  };

  findNewestProjectId: TProjectsService["findNewestProjectId"] = async ({ orgId, type }) =>
    [...this.rows.values()].filter((project) => project.orgId === orgId && project.type === type).at(-1)?.id ?? null;

  findNewestLiveProjectId: TProjectsService["findNewestLiveProjectId"] = async ({ orgId, type }) =>
    [...this.rows.values()]
      .filter((project) => project.orgId === orgId && project.type === type && !project.deleteAfter)
      .at(-1)?.id ?? null;

  findProjectLabelsIncludingDeleted: TProjectsService["findProjectLabelsIncludingDeleted"] = async (projectIds) =>
    projectIds.flatMap((id) => {
      const row = this.rows.get(id);
      return row ? [{ id: row.id, name: row.name, type: row.type, orgId: row.orgId }] : [];
    });

  findProjectNames: TProjectsService["findProjectNames"] = async (projectIds) =>
    projectIds.flatMap((id) => {
      const row = this.rows.get(id);
      return row && !row.deleteAfter ? [{ id: row.id, name: row.name, orgId: row.orgId }] : [];
    });

  listLiveProjectIds: TProjectsService["listLiveProjectIds"] = async (projectIds) =>
    new Set(projectIds.filter((id) => this.rows.has(id) && !this.rows.get(id)?.deleteAfter));

  countWorkspaces: TProjectsService["countWorkspaces"] = async () => this.workspaces;

  countProjectIdentities = async () => 0;

  countProjectIdentitiesByKind = async () => ({ users: 0, identities: 0 });

  getProjectIdentityBreakdown: TProjectsService["getProjectIdentityBreakdown"] = async () => [];

  listOrgProjects: TProjectsService["listOrgProjects"] = async () => ({ projects: [], count: 0 });

  listProjectsByIds: TProjectsService["listProjectsByIds"] = async () => [];

  searchProjects: TProjectsService["searchProjects"] = async () => ({ projects: [], totalCount: 0 });

  findIncludingDeleted: TProjectsService["findIncludingDeleted"] = async (projectId) => {
    const row = this.rows.get(projectId);
    return row ? Project.restore(row) : null;
  };

  listDeletedProjects: TProjectsService["listDeletedProjects"] = async () => [];

  softDeleteProject = async () => null;

  expireDeletedProject = async () => null;

  within = () => ({
    lockAndCountWorkspaces: (orgId: string) => this.countWorkspaces(orgId),
    insertProject: async (): Promise<never> => {
      throw new Error("FakeProjectsService doesn't create projects");
    },
    findIncludingDeleted: (projectId: string) => this.findIncludingDeleted(projectId),
    restoreProject: async () => null,
    deleteProject: async () => null
  });
}
