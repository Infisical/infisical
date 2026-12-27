import { Knex } from "knex";

import { pgAdvisoryLockHashText } from "@app/lib/crypto/hashtext";
import { DatabaseError } from "@app/lib/errors";

import { TKmipLocks } from "../services/dependencies";

// Frozen: pods of the previous release take this exact id. With another key or hash, an old and a new pod creating one
// org's CA set at once wouldn't wait for each other, and the second insert would fail on the unique orgId.
export const KMIP_LOCK_IDS = {
  orgKmipCaInit: (orgId: string) => pgAdvisoryLockHashText(`org-kmip-init:${orgId}`)
};

export class PostgresKmipLocks implements TKmipLocks {
  constructor(private readonly trx: Knex) {}

  async orgKmipCaInit(orgId: string): Promise<void> {
    try {
      await this.trx.raw("SELECT pg_advisory_xact_lock(?)", [KMIP_LOCK_IDS.orgKmipCaInit(orgId)]);
    } catch (error) {
      throw new DatabaseError({ error, name: "AcquireOrgKmipCaInitLock" });
    }
  }
}
