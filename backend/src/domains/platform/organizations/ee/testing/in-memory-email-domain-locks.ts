import { TStoreLocks } from "@app/domains/lib/transactions";

import { TEmailDomainLocks } from "../services/dependencies";

// Same key as the Postgres lock, on the in-memory runner's per-key mutex.
export class InMemoryEmailDomainLocks implements TEmailDomainLocks {
  constructor(private readonly locks: TStoreLocks) {}

  async domainClaim() {
    await this.locks.acquire("org-email-domain-creation");
  }
}
