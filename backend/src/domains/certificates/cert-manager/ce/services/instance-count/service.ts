import { TReadOptions } from "@app/domains/lib/data-access";

import { TCertManagerInstanceCounts, TCertManagerInstanceCountStore } from "../dependencies";

export type { TCertManagerInstanceCounts };

export type TCertManagerInstanceCountService = {
  getInstanceCounts(options?: TReadOptions): Promise<TCertManagerInstanceCounts>;
};

export class CertManagerInstanceCountService implements TCertManagerInstanceCountService {
  constructor(private readonly certManagerInstanceCountStore: TCertManagerInstanceCountStore) {}

  getInstanceCounts(options?: TReadOptions) {
    return this.certManagerInstanceCountStore.getInstanceCounts(options);
  }
}
