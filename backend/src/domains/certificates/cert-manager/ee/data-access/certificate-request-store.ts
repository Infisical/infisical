import { TableName } from "@app/db/schemas";
import { inList, TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { DatabaseError } from "@app/lib/errors";

import { TCertificateRequestStore } from "../services/dependencies";

// Reads certificate_requests, which no domain owns yet. Declared exception, see ../../AGENTS.md.
export class CertificateRequestStore implements TCertificateRequestStore {
  constructor(private readonly connection: TStoreConnection) {}

  async listIdsByCertificateIds(certificateIds: string[], options?: TReadOptions): Promise<string[]> {
    if (!certificateIds.length) return [];
    try {
      const knex = this.connection.reader(options);
      const rows = (await knex(TableName.CertificateRequests)
        .where(inList(knex, "certificateId", certificateIds, "uuid"))
        .select("id")) as { id: string }[];
      return rows.map((row) => row.id);
    } catch (error) {
      throw new DatabaseError({ error, name: "Find certificate request IDs by certificate IDs" });
    }
  }
}
