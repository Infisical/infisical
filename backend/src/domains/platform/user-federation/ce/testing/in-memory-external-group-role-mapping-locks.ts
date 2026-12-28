import { TStoreLocks } from "@app/domains/lib/transactions";

import { TExternalGroupRoleMappingLocks } from "../services/dependencies";

// Same key as the Postgres lock, on the in-memory runner's per-key mutex.
export class InMemoryExternalGroupRoleMappingLocks implements TExternalGroupRoleMappingLocks {
  constructor(private readonly locks: TStoreLocks) {}

  async lockOrgMappings(orgId: string): Promise<void> {
    await this.locks.acquire(`external-group-org-role-mapping-update:${orgId}`);
  }
}
