import { TReadOptions } from "@app/domains/lib/data-access";

import { TAccessControlInstanceCounts, TAccessControlInstanceCountService } from "../services/instance-count/service";

export class FakeAccessControlInstanceCountService implements TAccessControlInstanceCountService {
  counts: TAccessControlInstanceCounts = {
    groups: 0,
    customProjectRoles: 0,
    customOrgRoles: 0,
    acceptedUsersByOrg: []
  };

  lastOptions?: TReadOptions;

  async getInstanceCounts(options?: TReadOptions) {
    this.lastOptions = options;
    return this.counts;
  }
}
