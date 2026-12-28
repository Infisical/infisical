import { TableName } from "@app/db/schemas";
import { inList, TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { DatabaseError } from "@app/lib/errors";

import { TPamAccountStore } from "../services/dependencies";

// Reads pam_accounts, which legacy PAM code still writes. Declared exception, see ../../AGENTS.md.
export class PamAccountStore implements TPamAccountStore {
  constructor(private readonly connection: TStoreConnection) {}

  async listIdsInFolders(folderIds: string[], options?: TReadOptions): Promise<string[]> {
    if (!folderIds.length) return [];
    try {
      const knex = this.connection.reader(options);
      const rows = (await knex(TableName.PamAccount)
        .where(inList(knex, "folderId", folderIds, "uuid"))
        .select("id")) as { id: string }[];
      return rows.map((row) => row.id);
    } catch (error) {
      throw new DatabaseError({ error, name: "List PAM account IDs in folders" });
    }
  }
}
