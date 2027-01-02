import { TReadOptions } from "@app/domains/lib/data-access";

import { TMachineIdentitiesInstanceCounts, TMachineIdentitiesInstanceCountStore } from "../dependencies";

export type { TMachineIdentitiesInstanceCounts };

export type TMachineIdentitiesInstanceCountService = {
  getInstanceCounts(options?: TReadOptions): Promise<TMachineIdentitiesInstanceCounts>;
};

export class MachineIdentitiesInstanceCountService implements TMachineIdentitiesInstanceCountService {
  constructor(private readonly machineIdentitiesInstanceCountStore: TMachineIdentitiesInstanceCountStore) {}

  getInstanceCounts(options?: TReadOptions): Promise<TMachineIdentitiesInstanceCounts> {
    return this.machineIdentitiesInstanceCountStore.getInstanceCounts(options);
  }
}
