import { Knex } from "knex";

import { pgAdvisoryLockHashText } from "@app/lib/crypto/hashtext";
import { DatabaseError } from "@app/lib/errors";

import { TExternalGroupRoleMappingLocks } from "../services/dependencies";

// Frozen: the key PgSqlLock.ExternalGroupOrgRoleMappingUpdate in @app/keystore/keystore computes, which pods of the
// previous release take. Changing it or the hash (generic domain locks use hashtextextended) would let their save and
// a domain save of the same org's mappings run at once during a rolling deploy and overwrite each other unchecked.
export const EXTERNAL_GROUP_ROLE_MAPPING_LOCK_IDS = {
  orgMappings: (orgId: string) => pgAdvisoryLockHashText(`external-group-org-role-mapping-update:${orgId}`)
};

export class PostgresExternalGroupRoleMappingLocks implements TExternalGroupRoleMappingLocks {
  constructor(private readonly trx: Knex) {}

  async lockOrgMappings(orgId: string): Promise<void> {
    try {
      await this.trx.raw("SELECT pg_advisory_xact_lock(?)", [EXTERNAL_GROUP_ROLE_MAPPING_LOCK_IDS.orgMappings(orgId)]);
    } catch (error) {
      throw new DatabaseError({ error, name: "LockExternalGroupOrgRoleMappings" });
    }
  }
}
