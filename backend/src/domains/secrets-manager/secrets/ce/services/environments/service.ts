import { TDeletedEnvironment, TEnvironmentStore } from "../dependencies";

export type TEnvironmentSummary = { id: string; slug: string; name: string };

export type TSecretsEnvironmentService = {
  // Position order. A project with none maps to an empty list.
  findLiveEnvironments(projectIds: string[]): Promise<Map<string, TEnvironmentSummary[]>>;
  findDeletedEnvironments(projectId: string): Promise<TDeletedEnvironment[]>;
};

// No access check: the caller checks the actor may see the projects.
export class SecretsEnvironmentService implements TSecretsEnvironmentService {
  constructor(private readonly environmentStore: TEnvironmentStore) {}

  async findLiveEnvironments(projectIds: string[]): Promise<Map<string, TEnvironmentSummary[]>> {
    const byProject = new Map<string, TEnvironmentSummary[]>(projectIds.map((id) => [id, []]));
    const rows = await this.environmentStore.findLive(projectIds);
    rows.forEach(({ projectId, id, slug, name }) => byProject.get(projectId)?.push({ id, slug, name }));
    return byProject;
  }

  findDeletedEnvironments(projectId: string): Promise<TDeletedEnvironment[]> {
    return this.environmentStore.findDeleted(projectId);
  }
}
