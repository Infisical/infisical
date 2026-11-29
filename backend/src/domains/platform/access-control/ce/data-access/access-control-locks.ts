import { Knex } from "knex";

import { pgAdvisoryLockHashText } from "@app/lib/crypto/hashtext";
import { DatabaseError } from "@app/lib/errors";

import { TAccessControlLocks } from "../services/dependencies";

// Above this many actors one transaction takes the tenant lock exclusively instead of one lock per actor: each key is
// a slot in Postgres's shared lock table (about 6,400 on default settings), so a SCIM sync adding thousands would
// otherwise fill it and fail unrelated transactions instance-wide.
export const ORG_ACCESS_LOCK_ESCALATION_THRESHOLD = 500;

// Frozen: these are the keys PgSqlLock in @app/keystore/keystore computes, which legacy writers still take. Changing a
// key or the hash (generic domain locks use hashtextextended) would let a legacy writer and Access Control pass the
// same check at once.
export const ACCESS_CONTROL_LOCK_IDS = {
  orgAccessReconcile: (actorId: string) => pgAdvisoryLockHashText(`org-access-reconcile:${actorId}`),
  orgAccessReconcileScope: (rootOrgId: string) => pgAdvisoryLockHashText(`org-access-reconcile-scope:${rootOrgId}`),
  lastAdminGuard: (scope: "org" | "project", scopeId: string) =>
    pgAdvisoryLockHashText(`last-admin-guard:${scope}:${scopeId}`)
};

// Postgres compares uuids case-insensitively but the key hashes the text, so two spellings of one id would take two
// locks.
const canonicalUuid = (id: string) => id.trim().toLowerCase();

export class PostgresAccessControlLocks implements TAccessControlLocks {
  constructor(private readonly trx: Knex) {}

  async lastAdmin(scope: "org" | "project", scopeId: string): Promise<void> {
    try {
      await this.trx.raw("SELECT pg_advisory_xact_lock(?)", [ACCESS_CONTROL_LOCK_IDS.lastAdminGuard(scope, scopeId)]);
    } catch (error) {
      throw new DatabaseError({ error, name: "LockLastAdminGuard" });
    }
  }

  // Tenant first, then the sorted actors in one statement, so two callers can't deadlock. The tenant is the root org
  // because access never crosses one.
  async orgAccess({ rootOrgId, actorIds }: { rootOrgId: string; actorIds: string[] }): Promise<void> {
    const actorKeys = [...new Set(actorIds.map(canonicalUuid))]
      .sort()
      .map((actorId) => ACCESS_CONTROL_LOCK_IDS.orgAccessReconcile(actorId));
    if (!actorKeys.length) return;
    const scopeKey = ACCESS_CONTROL_LOCK_IDS.orgAccessReconcileScope(canonicalUuid(rootOrgId));
    try {
      if (actorKeys.length > ORG_ACCESS_LOCK_ESCALATION_THRESHOLD) {
        await this.trx.raw("SELECT pg_advisory_xact_lock(?)", [scopeKey]);
        return;
      }
      await this.trx.raw("SELECT pg_advisory_xact_lock_shared(?)", [scopeKey]);
      await this.trx.raw("SELECT pg_advisory_xact_lock(k) FROM unnest(?::int[]) AS k", [actorKeys]);
    } catch (error) {
      throw new DatabaseError({ error, name: "LockActorsForOrgAccess" });
    }
  }
}
