import type { TReadOptions } from "@app/domains/lib/data-access";

export type TPamAccountStore = {
  // Any project's accounts: the caller passes folders of one project.
  listIdsInFolders(folderIds: string[], options?: TReadOptions): Promise<string[]>;
};
