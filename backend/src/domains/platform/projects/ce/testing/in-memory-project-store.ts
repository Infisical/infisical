import { randomUUID } from "node:crypto";

import { ProjectsSchema, ProjectType, TProjects } from "@app/db/schemas";
import { RuleViolationError } from "@app/domains/lib/errors";

import { NewProject } from "../models/new-project";
import { Project, TProjectRecord } from "../models/project";
import { TOrgProjectPage, TProjectName, TProjectSearch, TProjectStore } from "../services/dependencies";

const UNCOUNTED_WORKSPACE_TYPES: string[] = [
  ProjectType.CertificateManager,
  ProjectType.SecretScanning,
  ProjectType.PAM,
  ProjectType.AgentVault
];

type TStoredProject = TProjectRecord & { deleteAfter: Date | null; rootOrgId: string };

// Like ProjectStore over the projects a test adds. Sub-orgs come from the root org id passed when adding.
export class InMemoryProjectStore implements TProjectStore {
  private readonly projects = new Map<string, TStoredProject>();

  private readonly versions = new Map<string, number>();

  add(
    record: Partial<TProjectRecord> & Pick<TProjectRecord, "orgId">,
    { rootOrgId, deleteAfter = null }: { rootOrgId?: string; deleteAfter?: Date | null } = {}
  ): Project {
    const id = record.id ?? randomUUID();
    const stored: TStoredProject = {
      id,
      name: `project-${id}`,
      slug: `project-${id}`,
      type: ProjectType.SecretManager,
      enforceEncryptedSecretManagerSecretMetadata: false,
      ...record,
      deleteAfter,
      rootOrgId: rootOrgId ?? record.orgId
    };
    this.projects.set(id, stored);
    return InMemoryProjectStore.toProject(stored);
  }

  scheduleDeletion(projectId: string, deleteAfter: Date): void {
    const stored = this.projects.get(projectId);
    if (stored) this.projects.set(projectId, { ...stored, deleteAfter });
    this.versions.set(projectId, (this.versions.get(projectId) ?? 0) + 1);
  }

  async countWorkspaces(orgId: string): Promise<number> {
    return [...this.projects.values()].filter(
      (project) =>
        !project.deleteAfter &&
        !UNCOUNTED_WORKSPACE_TYPES.includes(project.type) &&
        (project.orgId === orgId || project.rootOrgId === orgId)
    ).length;
  }

  async findProjectNames(projectIds: string[]): Promise<TProjectName[]> {
    return projectIds
      .map((id) => this.projects.get(id))
      .filter((project): project is TStoredProject => Boolean(project && !project.deleteAfter))
      .map(({ id, name, orgId }) => ({ id, name, orgId }));
  }

  async findById(projectId: string): Promise<Project | null> {
    const stored = this.projects.get(projectId);
    return stored && !stored.deleteAfter ? InMemoryProjectStore.toProject(stored) : null;
  }

  async findBySlug(orgId: string, slug: string): Promise<Project | null> {
    const stored = [...this.projects.values()].find(
      (project) => project.orgId === orgId && project.slug === slug && !project.deleteAfter
    );
    return stored ? InMemoryProjectStore.toProject(stored) : null;
  }

  // Counter stands in for updatedAt; every change through this store bumps it.
  async findVersion(projectId: string): Promise<string> {
    const stored = this.projects.get(projectId);
    if (!stored) return "missing";
    return `${this.versions.get(projectId) ?? 0}:${stored.deleteAfter?.toISOString() ?? ""}`;
  }

  async listOrgProjects(
    orgId: string,
    { search, limit, offset = 0 }: { search?: string; limit?: number; offset?: number }
  ): Promise<TOrgProjectPage> {
    const matching = [...this.projects.values()]
      .filter((project) => project.orgId === orgId && !project.deleteAfter)
      .filter((project) => !search || project.name.toLowerCase().includes(search.toLowerCase()))
      .sort((a, b) => a.name.localeCompare(b.name));
    const page = matching.slice(offset, limit ? offset + limit : undefined);
    const epoch = new Date(0);
    return {
      projects: page.map(({ deleteAfter: _d, rootOrgId: _r, ...record }) =>
        ProjectsSchema.parse({ ...record, createdAt: epoch, updatedAt: epoch })
      ),
      count: page.length ? matching.length : 0
    };
  }

  async findSlugHolder(orgId: string, slug: string): Promise<{ deleteAfter: Date | null } | null> {
    const holder = [...this.projects.values()].find((project) => project.orgId === orgId && project.slug === slug);
    return holder ? { deleteAfter: holder.deleteAfter } : null;
  }

  async insert(project: NewProject): Promise<TProjects> {
    const record = project.toJSON();
    if ([...this.projects.values()].some((stored) => stored.orgId === record.orgId && stored.slug === record.slug)) {
      throw new RuleViolationError({
        message: `A project with the slug "${record.slug}" already exists in your organization. Please choose a different name or slug.`
      });
    }
    this.add(
      {
        id: record.id,
        name: record.name,
        slug: record.slug,
        orgId: record.orgId,
        type: record.type,
        enforceEncryptedSecretManagerSecretMetadata: false
      },
      // Tests pass root orgs here; a sub-org's projects are added with add() and their root org id.
      { rootOrgId: record.orgId }
    );
    return ProjectsSchema.parse(record);
  }

  private static toRow({ deleteAfter: _d, rootOrgId: _r, ...record }: TStoredProject): TProjects {
    const epoch = new Date(0);
    return ProjectsSchema.parse({ ...record, createdAt: epoch, updatedAt: epoch });
  }

  private static byName(a: TStoredProject, b: TStoredProject): number {
    const byLowerName = a.name.toLowerCase().localeCompare(b.name.toLowerCase());
    return byLowerName || a.id.localeCompare(b.id);
  }

  async listByIds({
    projectIds,
    orgIds,
    type,
    limit,
    offset = 0
  }: {
    projectIds: string[];
    orgIds: string[];
    type?: ProjectType;
    limit?: number;
    offset?: number;
  }): Promise<{ projects: TProjects[]; totalCount: number }> {
    const matching = [...this.projects.values()]
      .filter(
        (project) =>
          projectIds.includes(project.id) &&
          orgIds.includes(project.orgId) &&
          !project.deleteAfter &&
          (!type || project.type === type)
      )
      .sort((a, b) => InMemoryProjectStore.byName(a, b));
    const page = matching.slice(offset, limit !== undefined ? offset + limit : undefined);
    return { projects: page.map((project) => InMemoryProjectStore.toRow(project)), totalCount: matching.length };
  }

  async findRow(filter: { projectId: string } | { orgId: string; slug: string }): Promise<TProjects | null> {
    const stored = [...this.projects.values()].find(
      (project) =>
        !project.deleteAfter &&
        ("projectId" in filter
          ? project.id === filter.projectId
          : project.orgId === filter.orgId && project.slug === filter.slug)
    );
    return stored ? InMemoryProjectStore.toRow(stored) : null;
  }

  async search({
    orgId,
    name,
    type,
    projectIds,
    limit,
    offset
  }: TProjectSearch): Promise<{ projects: TProjects[]; totalCount: number }> {
    const matching = [...this.projects.values()]
      .filter(
        (project) =>
          project.orgId === orgId &&
          !project.deleteAfter &&
          (!type || project.type === type) &&
          (!name || project.name.toLowerCase().includes(name.toLowerCase())) &&
          (!projectIds?.length || projectIds.includes(project.id))
      )
      .sort((a, b) => InMemoryProjectStore.byName(a, b));
    const page = matching.slice(offset, offset + limit);
    return {
      projects: page.map((project) => InMemoryProjectStore.toRow(project)),
      totalCount: page.length ? matching.length : 0
    };
  }

  private static toProject({ deleteAfter: _deleteAfter, rootOrgId: _rootOrgId, ...record }: TStoredProject): Project {
    return Project.restore(record);
  }
}
