import type { TReadOptions } from "@app/domains/lib/data-access";

import type { TPamInstanceCounts, TPamInstanceCountStore } from "../dependencies";

export type { TPamInstanceCounts };

export type TPamInstanceCountService = {
  getInstanceCounts(options?: TReadOptions): Promise<TPamInstanceCounts>;
};

export class PamInstanceCountService implements TPamInstanceCountService {
  constructor(private readonly pamInstanceCountStore: TPamInstanceCountStore) {}

  getInstanceCounts(options?: TReadOptions): Promise<TPamInstanceCounts> {
    return this.pamInstanceCountStore.getInstanceCounts(options);
  }
}
