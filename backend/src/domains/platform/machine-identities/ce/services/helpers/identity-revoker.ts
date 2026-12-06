import { TTransaction, TTransactionRunner } from "@app/domains/lib/transactions";
import { logger } from "@app/lib/logger";

import { RevocationMarker } from "../../models/revocation-marker";
import { TMachineIdentitiesStores, TRevocationCache } from "../dependencies";
import { TIdentityRevoker } from "./identity-lifecycle";

// Identity-wide revocation for the identity deletes until the access token service is built in this module. It writes
// the same marker and bumps the same version, so the module hands that service over in its place.
export class IdentityRevoker implements TIdentityRevoker {
  constructor(
    private readonly transactionRunner: TTransactionRunner<TMachineIdentitiesStores>,
    private readonly revocationCache: Pick<TRevocationCache, "bumpVersion">,
    private readonly maxTokenAgeSeconds: number
  ) {}

  within(tx: TTransaction) {
    return {
      insertIdentityRevocation: async (identityId: string) =>
        this.transactionRunner.within(tx).run(async ({ stores }) => {
          await stores.revocationStore.insert(
            RevocationMarker.forIdentity({ identityId, maxTokenAgeSeconds: this.maxTokenAgeSeconds })
          );
        })
    };
  }

  // Best effort: the marker already refuses the tokens; a missed bump only defers that to the verdict TTL.
  async bumpRevocationVersion(identityId: string): Promise<void> {
    try {
      await this.revocationCache.bumpVersion(identityId);
    } catch (error) {
      logger.error(error, `Failed to bump identity revocation version [identityId=${identityId}]`);
    }
  }
}
