import { Knex } from "knex";

import { pgAdvisoryLockHashText } from "@app/lib/crypto/hashtext";
import { DatabaseError } from "@app/lib/errors";

import { TOrganizationLocks } from "../services/dependencies";

// Frozen: the keys PgSqlLock.CreateOrganization and PgSqlLock.OrgInviteSeats in @app/keystore/keystore compute.
// Changing one or the hash (generic domain locks use hashtextextended) would let two pods on different releases create
// a user's first org twice, or invite past the org's seats together.
export const ORGANIZATION_LOCK_IDS = {
  createOrganization: (userId: string) => pgAdvisoryLockHashText(`create-organization:${userId}`),
  inviteSeats: (orgId: string) => pgAdvisoryLockHashText(`org-invite-seats:${orgId}`)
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

  async lockInviteSeats(orgId: string): Promise<void> {
    try {
      await this.trx.raw("SELECT pg_advisory_xact_lock(?)", [ORGANIZATION_LOCK_IDS.inviteSeats(orgId)]);
    } catch (error) {
      throw new DatabaseError({ error, name: "LockInviteSeats" });
    }
  }
}
