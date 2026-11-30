import { TDeletedEnvironment, TEnvironmentStore, TLiveEnvironment } from "../services/dependencies";

// Rows a test sets up directly; position order is the order they were added.
export class InMemoryEnvironmentStore implements TEnvironmentStore {
  readonly live: TLiveEnvironment[] = [];

  readonly deleted = new Map<string, TDeletedEnvironment[]>();

  async findLive(projectIds: string[]): Promise<TLiveEnvironment[]> {
    return this.live.filter((env) => projectIds.includes(env.projectId));
  }

  async findDeleted(projectId: string): Promise<TDeletedEnvironment[]> {
    return this.deleted.get(projectId) ?? [];
  }
}
