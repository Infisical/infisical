import { Knex } from "knex";

import { pgAdvisoryLockHashText } from "@app/lib/crypto/hashtext";
import { DatabaseError } from "@app/lib/errors";

import { TAlertingLocks } from "../services/dependencies";

// Frozen: same key and hash as PgSqlLock.AlertsPerResource in @app/keystore/keystore (not hashtextextended like other
// domain locks). Pods of the previous release take it during a deploy, so a change would let an old and a new pod
// both pass the per-resource alert limit.
export const ALERTING_LOCK_IDS = {
  alertsPerResource: (resourceType: string, resourceId: string) =>
    pgAdvisoryLockHashText(`alerts-per-resource:${resourceType}:${resourceId}`)
};

export class PostgresAlertingLocks implements TAlertingLocks {
  constructor(private readonly trx: Knex) {}

  async alertsPerResource(resourceType: string, resourceId: string): Promise<void> {
    try {
      await this.trx.raw("SELECT pg_advisory_xact_lock(?)", [
        ALERTING_LOCK_IDS.alertsPerResource(resourceType, resourceId)
      ]);
    } catch (error) {
      throw new DatabaseError({ error, name: "LockAlertsPerResource" });
    }
  }
}
