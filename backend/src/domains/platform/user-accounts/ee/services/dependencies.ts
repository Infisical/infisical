import { TStoreLocks } from "@app/domains/lib/transactions";

import { TUserStore } from "../../ce/services/dependencies";

export type TUserGroupMembershipStores = {
  userStore: TUserStore;
  locks: TStoreLocks;
};
