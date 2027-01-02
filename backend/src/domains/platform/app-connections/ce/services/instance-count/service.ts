import { TReadOptions } from "@app/domains/lib/data-access";

import { TAppConnectionsInstanceCounts, TAppConnectionsInstanceCountStore } from "../dependencies";

export type { TAppConnectionsInstanceCounts } from "../dependencies";

export type TAppConnectionsInstanceCountService = {
  getInstanceCounts(options?: TReadOptions): Promise<TAppConnectionsInstanceCounts>;
};

export class AppConnectionsInstanceCountService implements TAppConnectionsInstanceCountService {
  constructor(private readonly instanceCountStore: TAppConnectionsInstanceCountStore) {}

  getInstanceCounts(options?: TReadOptions): Promise<TAppConnectionsInstanceCounts> {
    return this.instanceCountStore.getInstanceCounts(options);
  }
}
