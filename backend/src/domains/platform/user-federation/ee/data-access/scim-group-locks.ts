import { Knex } from "knex";

import { pgAdvisoryLockHashText } from "@app/lib/crypto/hashtext";
import { DatabaseError } from "@app/lib/errors";

import { TScimGroupLocks } from "../services/dependencies";

// Frozen: the key PgSqlLock.ScimGroupUpdate in @app/keystore/keystore computes, which pods of the previous release
// still take around a SCIM PUT or PATCH during a rolling deploy. Changing it or the hash (generic domain locks use
// hashtextextended) would let their change and ours to the same group's members run at once and overwrite each other.
export const SCIM_GROUP_LOCK_IDS = {
  group: (groupId: string) => pgAdvisoryLockHashText(`scim-group-update:${groupId}`)
};

export class PostgresScimGroupLocks implements TScimGroupLocks {
  constructor(private readonly trx: Knex) {}

  async lockGroup(groupId: string): Promise<void> {
    try {
      await this.trx.raw("SELECT pg_advisory_xact_lock(?)", [SCIM_GROUP_LOCK_IDS.group(groupId)]);
    } catch (error) {
      throw new DatabaseError({ error, name: "LockScimGroup" });
    }
  }
}
