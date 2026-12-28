import { TDeletedEnvironment, TEnvironmentStore, TLiveEnvironment } from "../services/dependencies";

type TStoredLiveEnvironment = TLiveEnvironment & { position?: number };

export class InMemoryEnvironmentStore implements TEnvironmentStore {
  readonly live: TStoredLiveEnvironment[] = [];

  readonly deleted = new Map<string, TDeletedEnvironment[]>();

  async findLive(projectIds: string[]): Promise<TLiveEnvironment[]> {
    if (!projectIds.length) return [];
    return this.live
      .filter((env) => projectIds.includes(env.projectId))
      .sort((a, b) => a.projectId.localeCompare(b.projectId) || (a.position ?? 0) - (b.position ?? 0))
      .map(({ projectId, id, slug, name }) => ({ projectId, id, slug, name }));
  }

  async findDeleted(projectId: string): Promise<TDeletedEnvironment[]> {
    return this.deleted.get(projectId) ?? [];
  }
}
