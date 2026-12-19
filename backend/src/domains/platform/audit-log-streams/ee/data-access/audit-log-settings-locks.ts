import type { Knex } from "knex";

import { pgAdvisoryLockHashText } from "@app/lib/crypto/hashtext";
import { DatabaseError } from "@app/lib/errors";

import type { TAuditLogSettingsLocks } from "../services/dependencies";

// Frozen key and hash (pgAdvisoryLockHashText, as PgSqlLock.AuditLogSettingsUpdate in @app/keystore/keystore): pods of
// the previous release take this lock during a deploy, so a change would let an old and a new pod interleave their
// delete and insert of one scope's settings.
export const AUDIT_LOG_SETTINGS_LOCK_IDS = {
  settingsUpdate: (scopeId: string) => pgAdvisoryLockHashText(`audit-log-settings-update:${scopeId}`)
};

export class PostgresAuditLogSettingsLocks implements TAuditLogSettingsLocks {
  constructor(private readonly trx: Knex) {}

  async settingsUpdate(scopeId: string): Promise<void> {
    try {
      await this.trx.raw("SELECT pg_advisory_xact_lock(?)", [AUDIT_LOG_SETTINGS_LOCK_IDS.settingsUpdate(scopeId)]);
    } catch (error) {
      throw new DatabaseError({ error, name: "LockAuditLogSettingsUpdate" });
    }
  }
}
