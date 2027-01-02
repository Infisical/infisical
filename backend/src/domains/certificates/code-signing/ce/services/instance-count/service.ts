import { TReadOptions } from "@app/domains/lib/data-access";

import { TCodeSigningInstanceCounts, TCodeSigningInstanceCountStore } from "../dependencies";

export type { TCodeSigningInstanceCounts };

export type TCodeSigningInstanceCountService = {
  getInstanceCounts(options?: TReadOptions): Promise<TCodeSigningInstanceCounts>;
};

export class CodeSigningInstanceCountService implements TCodeSigningInstanceCountService {
  constructor(private readonly codeSigningInstanceCountStore: TCodeSigningInstanceCountStore) {}

  getInstanceCounts(options?: TReadOptions) {
    return this.codeSigningInstanceCountStore.getInstanceCounts(options);
  }
}
