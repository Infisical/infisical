import { TReadOptions } from "@app/domains/lib/data-access";

import { TUserAccountsInstanceCounts, TUserAccountsInstanceCountStore } from "../dependencies";

export type { TUserAccountsInstanceCounts };

export type TUserAccountsInstanceCountService = {
  getInstanceCounts(options?: TReadOptions): Promise<TUserAccountsInstanceCounts>;
};

export class UserAccountsInstanceCountService implements TUserAccountsInstanceCountService {
  constructor(private readonly userAccountsInstanceCountStore: TUserAccountsInstanceCountStore) {}

  getInstanceCounts(options?: TReadOptions): Promise<TUserAccountsInstanceCounts> {
    return this.userAccountsInstanceCountStore.getInstanceCounts(options);
  }
}
