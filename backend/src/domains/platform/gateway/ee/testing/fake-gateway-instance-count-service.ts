import { TReadOptions } from "@app/domains/lib/data-access";

import { TGatewayInstanceCounts, TGatewayInstanceCountService } from "../services/instance-count/service";

export class FakeGatewayInstanceCountService implements TGatewayInstanceCountService {
  counts: TGatewayInstanceCounts = { activeGateways: 0 };

  lastOptions?: TReadOptions;

  async getInstanceCounts(options?: TReadOptions): Promise<TGatewayInstanceCounts> {
    this.lastOptions = options;
    return this.counts;
  }
}
