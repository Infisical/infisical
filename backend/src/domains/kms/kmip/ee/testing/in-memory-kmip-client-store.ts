import { ProjectType } from "@app/db/schemas";
import { OrderByDirection } from "@app/lib/types";

import { KmipClient, TKmipClientRecord } from "../models/kmip-client";
import { TKmipClientChanges, TKmipClientStore, TListKmipClientsQuery } from "../services/dependencies";

type TSeededProject = { orgId: string; type: ProjectType; deleteAfter: Date | null };

const restoreRow = (row: TKmipClientRecord | undefined): KmipClient | null => (row ? KmipClient.restore(row) : null);

// Projects live in another table in Postgres: seed them with seedProject so findInProject, findInProjectWithOrg
// and countInOrg can join them.
export class InMemoryKmipClientStore implements TKmipClientStore {
  private rows = new Map<string, TKmipClientRecord>();

  private readonly projects = new Map<string, TSeededProject>();

  seedProject(
    id: string,
    {
      orgId,
      type = ProjectType.KMS,
      deleteAfter = null
    }: { orgId: string; type?: ProjectType; deleteAfter?: Date | null }
  ): void {
    this.projects.set(id, { orgId, type, deleteAfter });
  }

  // For the client certificate store, whose rows go with their client.
  has(id: string): boolean {
    return this.rows.has(id);
  }

  async findById(id: string): Promise<KmipClient | null> {
    return restoreRow(this.rows.get(id));
  }

  async findInProject({ id, projectId }: { id: string; projectId: string }): Promise<KmipClient | null> {
    const row = this.rows.get(id);
    const isProjectLive = this.projects.get(projectId)?.deleteAfter === null;
    return row?.projectId === projectId && isProjectLive ? KmipClient.restore(row) : null;
  }

  async findInProjectWithOrg({
    id,
    projectId
  }: {
    id: string;
    projectId: string;
  }): Promise<{ kmipClient: KmipClient; orgId: string } | null> {
    const kmipClient = await this.findInProject({ id, projectId });
    const project = this.projects.get(projectId);
    return kmipClient && project ? { kmipClient, orgId: project.orgId } : null;
  }

  async listByProject({
    projectId,
    offset,
    limit,
    orderBy,
    orderDirection,
    search
  }: TListKmipClientsQuery): Promise<{ kmipClients: KmipClient[]; totalCount: number }> {
    const sign = orderDirection === OrderByDirection.DESC ? -1 : 1;
    const matching = [...this.rows.values()]
      .filter((row) => row.projectId === projectId)
      .filter((row) => !search || row.name.toLowerCase().includes(search.toLowerCase()))
      .sort((a, b) => sign * (Number(a[orderBy] > b[orderBy]) - Number(a[orderBy] < b[orderBy])));
    return {
      kmipClients: matching.slice(offset, offset + limit).map((row) => KmipClient.restore(row)),
      totalCount: matching.length
    };
  }

  async countInOrg(orgId: string): Promise<number> {
    return [...this.rows.values()].filter((row) => {
      const project = this.projects.get(row.projectId);
      return project?.orgId === orgId && project.type === ProjectType.KMS && project.deleteAfter === null;
    }).length;
  }

  async insert(kmipClient: KmipClient): Promise<void> {
    if (this.rows.has(kmipClient.id)) throw new Error(`KMIP client ${kmipClient.id} already exists`);
    this.rows.set(kmipClient.id, kmipClient.toJSON());
  }

  async update(id: string, { name, description, permissions }: TKmipClientChanges): Promise<KmipClient | null> {
    const row = this.rows.get(id);
    if (!row) return null;
    const updated: TKmipClientRecord = {
      ...row,
      name: name ?? row.name,
      description: description ?? row.description,
      permissions: permissions ?? row.permissions
    };
    this.rows.set(id, updated);
    return KmipClient.restore(updated);
  }

  async delete(id: string): Promise<KmipClient | null> {
    const row = this.rows.get(id);
    this.rows.delete(id);
    return restoreRow(row);
  }

  snapshot(): unknown {
    return new Map(this.rows);
  }

  restore(snapshot: unknown): void {
    this.rows = new Map(snapshot as Map<string, TKmipClientRecord>);
  }
}
