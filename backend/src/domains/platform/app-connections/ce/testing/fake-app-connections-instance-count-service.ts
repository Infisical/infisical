import { TReadOptions } from "@app/domains/lib/data-access";

import { TAppConnectionsInstanceCounts, TAppConnectionsInstanceCountService } from "../services/instance-count/service";

export class FakeAppConnectionsInstanceCountService implements TAppConnectionsInstanceCountService {
  counts: TAppConnectionsInstanceCounts = { appConnections: 0 };

  lastOptions?: TReadOptions;

  async getInstanceCounts(options?: TReadOptions): Promise<TAppConnectionsInstanceCounts> {
    this.lastOptions = options;
    return this.counts;
  }
}
