import { TDbClient } from "@app/db";
import { singleStoreConnection } from "@app/domains/lib/data-access";
import { TransactionRunner } from "@app/domains/lib/transactions";
import { TGroupMemberService } from "@app/domains/platform/access-control/ce/module";
import { TUsageMeteringService } from "@app/domains/platform/license/ce/module";
import { TOrganizationsService } from "@app/domains/platform/organizations/ce/module";

import { UserStore } from "../ce/data-access/user-store";
import { TUserGroupMembershipStores } from "./services/dependencies";
import { TUserGroupMembershipService, UserGroupMembershipService } from "./services/user-group-memberships/service";

export type { TUserGroupMembershipService } from "./services/user-group-memberships/service";
export type {
  TUserGroupChange,
  TUserGroupMembershipChange,
  TUserGroupMembershipTransaction,
  TUserGroupRef
} from "./services/user-group-memberships/user-group-membership-transaction";

export type TUserAccountsEeDeps = {
  db: TDbClient;
  groupMemberService: TGroupMemberService;
  usageMeteringService: TUsageMeteringService;
  organizationsService: TOrganizationsService;
};

// User Accounts' paid features: the users in groups.
export class UserAccountsEeModule {
  readonly userGroupMembershipService: TUserGroupMembershipService;

  constructor({ db, groupMemberService, usageMeteringService, organizationsService }: TUserAccountsEeDeps) {
    this.userGroupMembershipService = new UserGroupMembershipService(
      new TransactionRunner<TUserGroupMembershipStores>(db, (trx, locks) => ({
        userStore: new UserStore(singleStoreConnection(trx)),
        locks
      })),
      groupMemberService,
      usageMeteringService,
      organizationsService
    );
  }
}
