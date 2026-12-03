import { Knex } from "knex";

import { pgAdvisoryLockHashText } from "@app/lib/crypto/hashtext";
import { DatabaseError } from "@app/lib/errors";

import { TOrganizationLocks } from "../services/dependencies";

// Frozen: same key as PgSqlLock.CreateOrganization (@app/keystore/keystore). Change the key or the hash (domain locks
// use hashtextextended) and pods on different releases can create a user's first org twice.
export const ORGANIZATION_LOCK_IDS = {
  createOrganization: (userId: string) => pgAdvisoryLockHashText(`create-organization:${userId}`)
};

export class PostgresOrganizationLocks implements TOrganizationLocks {
  constructor(private readonly trx: Knex) {}

  async tryLockOrganizationCreation(userId: string): Promise<boolean> {
    try {
      const result = await this.trx.raw<{ rows: { lock_acquired: boolean }[] }>(
        "SELECT pg_try_advisory_xact_lock(?) as lock_acquired",
        [ORGANIZATION_LOCK_IDS.createOrganization(userId)]
      );
      return Boolean(result?.rows[0]?.lock_acquired);
    } catch (error) {
      throw new DatabaseError({ error, name: "LockOrganizationCreation" });
    }
  }
}
