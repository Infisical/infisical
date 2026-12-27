import { randomUUID } from "node:crypto";

import { ProjectsSchema, ProjectType } from "@app/db/schemas";
import { TPrincipalActor } from "@app/domains/lib/actor-context";
import { RuleViolationError } from "@app/domains/lib/errors";

import { Project, TProjectRecord } from "../models/project";
import {
  TDeletedProjectView,
  TOrgProjectPage,
  TProjectLabel,
  TProjectName,
  TProjectSearch,
  TProjectSearchHit,
  TProjectStore
} from "../services/dependencies";

const UNCOUNTED_WORKSPACE_TYPES: string[] = [
  ProjectType.CertificateManager,
  ProjectType.SecretScanning,
  ProjectType.PAM,
  ProjectType.AgentVault
];

type TStoredProject = TProjectRecord & { rootOrgId: string };

// Like ProjectStore over the projects a test adds. Sub-orgs come from the root org id passed when adding.
export class InMemoryProjectStore implements TProjectStore {
  private readonly projects = new Map<string, TStoredProject>();

  private readonly versions = new Map<string, number>();

  // Builders pass memberships in from Access Control's store (project id to isDirect). Postgres reads them in SQL.
  private membershipLookup: ((member: TPrincipalActor) => Map<string, boolean>) | null = null;

  useMemberships(lookup: (member: TPrincipalActor) => Map<string, boolean>): void {
    this.membershipLookup = lookup;
  }

  private membershipsOf(member: TPrincipalActor): Map<string, boolean> {
    return this.membershipLookup?.(member) ?? new Map<string, boolean>();
  }

  add(
    record: Partial<TProjectRecord> & Pick<TProjectRecord, "orgId">,
    { rootOrgId, deleteAfter }: { rootOrgId?: string; deleteAfter?: Date | null } = {}
  ): Project {
    const id = record.id ?? randomUUID();
    const now = new Date();
    const parsed = ProjectsSchema.parse({
      id,
      name: `project-${id}`,
      slug: `project-${id}`,
      type: ProjectType.SecretManager,
      enforceEncryptedSecretManagerSecretMetadata: false,
      createdAt: now,
      updatedAt: now,
      ...record,
      ...(deleteAfter !== undefined ? { deleteAfter } : {})
    });
    const stored: TStoredProject = {
      ...parsed,
      rootOrgId: rootOrgId ?? record.orgId
    };
    this.projects.set(id, stored);
    this.bumpVersion(id);
    return InMemoryProjectStore.toProject(stored);
  }

  scheduleDeletion(projectId: string, deleteAfter: Date): void {
    const stored = this.projects.get(projectId);
    if (stored) this.projects.set(projectId, { ...stored, deleteAfter });
    this.bumpVersion(projectId);
  }

  snapshot() {
    return new Map([...this.projects].map(([id, row]) => [id, structuredClone(row)]));
  }

  restoreSnapshot(snapshot: unknown) {
    this.projects.clear();
    (snapshot as Map<string, TStoredProject>).forEach((row, id) => this.projects.set(id, row));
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

  async findIncludingDeleted(projectId: string): Promise<Project | null> {
    const stored = this.projects.get(projectId);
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
    return {
      projects: page.map((stored) => InMemoryProjectStore.toProject(stored)),
      count: page.length ? matching.length : 0
    };
  }

  async findSlugHolder(orgId: string, slug: string): Promise<{ deleteAfter: Date | null } | null> {
    const holder = [...this.projects.values()].find((project) => project.orgId === orgId && project.slug === slug);
    return holder ? { deleteAfter: holder.deleteAfter ?? null } : null;
  }

  async findNewestIdOfType({ orgId, type }: { orgId: string; type: ProjectType }): Promise<string | null> {
    const newest = [...this.projects.values()]
      .filter((project) => project.orgId === orgId && project.type === type)
      .reduce<TStoredProject | null>(
        (latest, project) => (!latest || project.createdAt >= latest.createdAt ? project : latest),
        null
      );
    return newest?.id ?? null;
  }

  async findNewestLiveIdOfType({ orgId, type }: { orgId: string; type: ProjectType }): Promise<string | null> {
    const newest = [...this.projects.values()]
      .filter((project) => project.orgId === orgId && project.type === type && !project.deleteAfter)
      .reduce<TStoredProject | null>(
        (latest, project) => (!latest || project.createdAt >= latest.createdAt ? project : latest),
        null
      );
    return newest?.id ?? null;
  }

  async findLabelsIncludingDeleted(projectIds: string[]): Promise<TProjectLabel[]> {
    return projectIds
      .map((id) => this.projects.get(id))
      .filter((project): project is TStoredProject => Boolean(project))
      .map(({ id, name, type, orgId }) => ({ id, name, type, orgId }));
  }

  async insert(project: Project): Promise<Project> {
    const record = project.toJSON();
    if ([...this.projects.values()].some((stored) => stored.orgId === record.orgId && stored.slug === record.slug)) {
      throw new RuleViolationError({
        message: `A project with the slug "${record.slug}" already exists in your organization. Please choose a different name or slug.`
      });
    }
    return this.add(record, { rootOrgId: record.orgId });
  }

  async listByIds({ projectIds, orgIds }: { projectIds: string[]; orgIds: string[] }): Promise<Project[]> {
    return [...this.projects.values()]
      .filter((project) => projectIds.includes(project.id) && orgIds.includes(project.orgId) && !project.deleteAfter)
      .sort((a, b) => InMemoryProjectStore.byName(a, b))
      .map((project) => InMemoryProjectStore.toProject(project));
  }

  async search({
    orgId,
    member,
    name,
    type,
    projectIds,
    limit,
    offset
  }: TProjectSearch): Promise<{ projects: TProjectSearchHit[]; totalCount: number }> {
    const memberships = this.membershipsOf(member);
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
      projects: page.map((project) => ({
        project: InMemoryProjectStore.toProject(project),
        isMember: memberships.has(project.id),
        isDirectMember: Boolean(memberships.get(project.id))
      })),
      totalCount: page.length ? matching.length : 0
    };
  }

  async listDeleted(orgId: string, type?: string): Promise<TDeletedProjectView[]> {
    const now = Date.now();
    return [...this.projects.values()]
      .filter((row) => row.orgId === orgId && row.softDeletedAt && row.deleteAfter && row.deleteAfter.getTime() > now)
      .filter((row) => !type || row.type === type)
      .sort((a, b) => (a.deleteAfter as Date).getTime() - (b.deleteAfter as Date).getTime())
      .map((row) => {
        let deletedBy: TDeletedProjectView["deletedBy"] = null;
        if (row.deletedByActorId && row.deletedByActorType === "user") {
          deletedBy = {
            type: "user",
            id: row.deletedByActorId,
            email: null,
            username: null,
            firstName: null,
            lastName: null
          };
        } else if (row.deletedByActorId && row.deletedByActorType === "identity") {
          deletedBy = { type: "identity", id: row.deletedByActorId, name: "" };
        }
        return {
          id: row.id,
          name: row.name,
          type: row.type,
          deleteAfter: row.deleteAfter as Date,
          softDeletedAt: row.softDeletedAt as Date,
          deletedBy
        };
      });
  }

  async softDelete(project: Project): Promise<Project | null> {
    return this.write(project.id, (row) => !row.deleteAfter, {
      deleteAfter: project.deleteAfter,
      softDeletedAt: project.softDeletedAt,
      deletedByActorType: project.deletedByActorType,
      deletedByActorId: project.deletedByActorId,
      slug: project.slug
    });
  }

  async expire(project: Project): Promise<Project | null> {
    return this.write(project.id, (row) => Boolean(row.deleteAfter), {
      deleteAfter: project.deleteAfter,
      slug: project.slug
    });
  }

  async restore(projectId: string, now: Date): Promise<Project | null> {
    return this.write(projectId, (row) => Boolean(row.deleteAfter && row.deleteAfter.getTime() > now.getTime()), {
      deleteAfter: null,
      softDeletedAt: null,
      deletedByActorType: null,
      deletedByActorId: null
    });
  }

  async deleteById(projectId: string): Promise<Project | null> {
    const row = this.projects.get(projectId);
    if (!row) return null;
    this.projects.delete(projectId);
    this.bumpVersion(projectId);
    return InMemoryProjectStore.toProject(row);
  }

  private bumpVersion(projectId: string) {
    this.versions.set(projectId, (this.versions.get(projectId) ?? 0) + 1);
  }

  private write(projectId: string, when: (row: TStoredProject) => boolean, changes: Partial<TProjectRecord>) {
    const row = this.projects.get(projectId);
    if (!row || !when(row)) return null;
    const updated: TStoredProject = { ...row, ...changes, updatedAt: new Date() };
    this.projects.set(projectId, updated);
    this.bumpVersion(projectId);
    return InMemoryProjectStore.toProject(updated);
  }

  private static byName(a: TStoredProject, b: TStoredProject): number {
    const byLowerName = a.name.toLowerCase().localeCompare(b.name.toLowerCase());
    return byLowerName || a.id.localeCompare(b.id);
  }

  private static toProject({ rootOrgId: _rootOrgId, ...record }: TStoredProject): Project {
    return Project.restore(structuredClone(record));
  }
}
