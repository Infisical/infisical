import { TReadOptions } from "@app/domains/lib/data-access";

import { TProjectsInstanceCounts, TProjectsInstanceCountStore } from "../dependencies";

export type { TProjectsInstanceCounts };

export type TProjectsInstanceCountService = {
  getInstanceCounts(options?: TReadOptions): Promise<TProjectsInstanceCounts>;
};

export class ProjectsInstanceCountService implements TProjectsInstanceCountService {
  constructor(private readonly projectsInstanceCountStore: TProjectsInstanceCountStore) {}

  getInstanceCounts(options?: TReadOptions): Promise<TProjectsInstanceCounts> {
    return this.projectsInstanceCountStore.getInstanceCounts(options);
  }
}
