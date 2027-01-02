import { TReadOptions } from "@app/domains/lib/data-access";

import { TGatewayInstanceCounts, TGatewayInstanceCountStore } from "../dependencies";

export type { TGatewayInstanceCounts } from "../dependencies";

export type TGatewayInstanceCountService = {
  getInstanceCounts(options?: TReadOptions): Promise<TGatewayInstanceCounts>;
};

export class GatewayInstanceCountService implements TGatewayInstanceCountService {
  constructor(private readonly instanceCountStore: TGatewayInstanceCountStore) {}

  getInstanceCounts(options?: TReadOptions): Promise<TGatewayInstanceCounts> {
    return this.instanceCountStore.getInstanceCounts(options);
  }
}
