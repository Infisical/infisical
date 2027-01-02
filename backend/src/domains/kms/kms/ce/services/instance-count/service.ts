import { TReadOptions } from "@app/domains/lib/data-access";

import { TKmsInstanceCounts, TKmsInstanceCountStore } from "../dependencies";

export type { TKmsInstanceCounts };

export type TKmsInstanceCountService = {
  getInstanceCounts(options?: TReadOptions): Promise<TKmsInstanceCounts>;
};

export class KmsInstanceCountService implements TKmsInstanceCountService {
  constructor(private readonly kmsInstanceCountStore: TKmsInstanceCountStore) {}

  getInstanceCounts(options?: TReadOptions) {
    return this.kmsInstanceCountStore.getInstanceCounts(options);
  }
}
