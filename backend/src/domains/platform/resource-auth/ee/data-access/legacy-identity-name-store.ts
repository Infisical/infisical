import { TableName } from "@app/db/schemas";
import { TReadOptions, TStoreConnection } from "@app/domains/lib/data-access";
import { DatabaseError } from "@app/lib/errors";
import { isUuidV4 } from "@app/lib/validator/validate-uuid";

import { TLegacyIdentityNameStore } from "../services/dependencies";

// Reads identities, which Machine Identities owns, only to name the identity a legacy gateway or relay is bound to
// (declared in AGENTS.md: Resource Auth is built first, so it can't take Machine Identities' identityService).
export class LegacyIdentityNameStore implements TLegacyIdentityNameStore {
  constructor(private readonly connection: TStoreConnection) {}

  async findName(identityId: string, options?: TReadOptions): Promise<string | null> {
    if (!isUuidV4(identityId)) return null;
    try {
      const row = (await this.connection
        .reader(options)(TableName.Identity)
        .where({ id: identityId })
        .first("name")) as { name: string } | undefined;
      return row?.name ?? null;
    } catch (error) {
      throw new DatabaseError({ error, name: "FindLegacyIdentityName" });
    }
  }
}
