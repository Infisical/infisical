import { randomUUID } from "node:crypto";

import { TPamAccountStore } from "../services/dependencies";

export class InMemoryPamAccountStore implements TPamAccountStore {
  private readonly folderOf = new Map<string, string | null>();

  addAccount(folderId: string | null): string {
    const id = randomUUID();
    this.folderOf.set(id, folderId);
    return id;
  }

  async listIdsInFolders(folderIds: string[]): Promise<string[]> {
    const wanted = new Set(folderIds);
    return [...this.folderOf.entries()]
      .filter(([, folderId]) => folderId !== null && wanted.has(folderId))
      .map(([id]) => id);
  }
}
