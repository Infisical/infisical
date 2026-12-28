import { Knex } from "knex";

import { pgAdvisoryLockHashText } from "@app/lib/crypto/hashtext";
import { DatabaseError } from "@app/lib/errors";

import { TEmailDomainLocks } from "../services/dependencies";

// Frozen: same key as PgSqlLock.EmailDomainCreationLock (@app/keystore/keystore), which a pod of the previous release
// takes during a rolling deploy. Change the key or the hash and both can claim one domain at once.
export const EMAIL_DOMAIN_LOCK_IDS = {
  domainClaim: () => pgAdvisoryLockHashText("org-email-domain-creation")
};

export class PostgresEmailDomainLocks implements TEmailDomainLocks {
  constructor(private readonly trx: Knex) {}

  async domainClaim(): Promise<void> {
    try {
      await this.trx.raw("SELECT pg_advisory_xact_lock(?)", [EMAIL_DOMAIN_LOCK_IDS.domainClaim()]);
    } catch (error) {
      throw new DatabaseError({ error, name: "LockEmailDomainClaim" });
    }
  }
}
