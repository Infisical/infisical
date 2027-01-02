import { TReadOptions } from "@app/domains/lib/data-access";

import { TUserFederationInstanceCounts, TUserFederationInstanceCountStore } from "../dependencies";

export type { TUserFederationInstanceCounts } from "../dependencies";

export type TUserFederationInstanceCountService = {
  getInstanceCounts(options?: TReadOptions): Promise<TUserFederationInstanceCounts>;
};

export class UserFederationInstanceCountService implements TUserFederationInstanceCountService {
  constructor(private readonly instanceCountStore: TUserFederationInstanceCountStore) {}

  getInstanceCounts(options?: TReadOptions): Promise<TUserFederationInstanceCounts> {
    return this.instanceCountStore.getInstanceCounts(options);
  }
}
