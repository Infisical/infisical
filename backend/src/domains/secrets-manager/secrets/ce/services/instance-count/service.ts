import { TReadOptions } from "@app/domains/lib/data-access";

import { TSecretsInstanceCounts, TSecretsInstanceCountStore } from "../dependencies";

export type { TSecretsInstanceCounts };

export type TSecretsInstanceCountService = {
  getInstanceCounts(options?: TReadOptions): Promise<TSecretsInstanceCounts>;
};

export class SecretsInstanceCountService implements TSecretsInstanceCountService {
  constructor(private readonly secretsInstanceCountStore: TSecretsInstanceCountStore) {}

  getInstanceCounts(options?: TReadOptions) {
    return this.secretsInstanceCountStore.getInstanceCounts(options);
  }
}
