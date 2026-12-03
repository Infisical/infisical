import { TDbClient } from "@app/db";
import { poolStoreConnection, singleStoreConnection } from "@app/domains/lib/data-access";
import { TransactionRunner } from "@app/domains/lib/transactions";
import { TGroupManagementService, TGroupMemberService } from "@app/domains/platform/access-control/ce/module";
import { TUsageMeteringService } from "@app/domains/platform/license/ce/module";
import { TOrganizationsService, TOrgPermissionService } from "@app/domains/platform/organizations/ce/module";

import { UserStore } from "../ce/data-access/user-store";
import { TSsoDirectory } from "../ce/services/dependencies";
import { TUserGroupMembershipStores } from "./services/dependencies";
import { TUserGroupMembershipService, UserGroupMembershipService } from "./services/user-group-memberships/service";

export { registerUserGroupMemberRouter } from "./router/group-member-router";
export type { TUserGroupMemberRouterDeps } from "./router/group-member-router";
export type { TGroupUserView, TUserGroupMembershipService } from "./services/user-group-memberships/service";
export type {
  TUserGroupChange,
  TUserGroupMembershipTransaction,
  TUserGroupRef
} from "./services/user-group-memberships/user-group-membership-transaction";

export type TUserAccountsEeDeps = {
  db: TDbClient;
  orgPermissionService: TOrgPermissionService;
  groupManagementService: Pick<TGroupManagementService, "findOrgGroup">;
  groupMemberService: TGroupMemberService;
  usageMeteringService: TUsageMeteringService;
  organizationsService: Pick<TOrganizationsService, "resolveRootOrgId">;
  ssoDirectory: TSsoDirectory;
};

// User Accounts' paid features: the users in groups.
export class UserAccountsEeModule {
  readonly userGroupMembershipService: TUserGroupMembershipService;

  constructor({
    db,
    orgPermissionService,
    groupManagementService,
    groupMemberService,
    usageMeteringService,
    organizationsService,
    ssoDirectory
  }: TUserAccountsEeDeps) {
    this.userGroupMembershipService = new UserGroupMembershipService(
      new UserStore(poolStoreConnection(db)),
      new TransactionRunner<TUserGroupMembershipStores>(db, (trx, locks) => ({
        userStore: new UserStore(singleStoreConnection(trx)),
        locks
      })),
      orgPermissionService,
      groupManagementService,
      groupMemberService,
      usageMeteringService,
      organizationsService,
      ssoDirectory
    );
  }
}
