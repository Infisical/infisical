import { TLegacyIdentityNameStore } from "../services/dependencies";

export class InMemoryLegacyIdentityNameStore implements TLegacyIdentityNameStore {
  private names = new Map<string, string>();

  addIdentity(identityId: string, name: string): void {
    this.names.set(identityId, name);
  }

  async findName(identityId: string): Promise<string | null> {
    return this.names.get(identityId) ?? null;
  }

  snapshot(): unknown {
    return [...this.names.entries()];
  }

  restore(snapshot: unknown): void {
    this.names = new Map(snapshot as [string, string][]);
  }
}
