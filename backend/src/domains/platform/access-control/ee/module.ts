import { TDbClient } from "@app/db";
import { poolStoreConnection, singleStoreConnection } from "@app/domains/lib/data-access";
import { TransactionRunner } from "@app/domains/lib/transactions";

import { MembershipStore } from "../ce/data-access/membership-store";
import { TGroupManagementService } from "../ce/services/dependencies";
import { GroupStore } from "./data-access/group-store";
import { TGroupStores } from "./services/dependencies";
import { GroupManagementService } from "./services/groups/service";

export type TAccessControlEeDeps = { db: TDbClient };

// Access Control's paid half: managing groups. Other domains reach it through TGroupManagementService (ce/), wired in
// domains.ts.
export class AccessControlEeModule {
  readonly groupManagementService: TGroupManagementService;

  constructor({ db }: TAccessControlEeDeps) {
    this.groupManagementService = new GroupManagementService(
      new GroupStore(poolStoreConnection(db)),
      new TransactionRunner<TGroupStores>(db, (trx, locks) => {
        const single = singleStoreConnection(trx);
        return { groupStore: new GroupStore(single), membershipStore: new MembershipStore(single), locks };
      })
    );
  }
}
