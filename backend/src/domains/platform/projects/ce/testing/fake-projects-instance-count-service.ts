import { TReadOptions } from "@app/domains/lib/data-access";

import { TProjectsInstanceCounts, TProjectsInstanceCountService } from "../services/instance-count/service";

export class FakeProjectsInstanceCountService implements TProjectsInstanceCountService {
  counts: TProjectsInstanceCounts = {
    projects: 0,
    projectTypeBreakdown: {},
    projectsByOrg: []
  };

  lastOptions?: TReadOptions;

  async getInstanceCounts(options?: TReadOptions) {
    this.lastOptions = options;
    return this.counts;
  }
}
