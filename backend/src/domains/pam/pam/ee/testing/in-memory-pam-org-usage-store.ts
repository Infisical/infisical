import { TPamOrgUsageStore, TPamRootOrgUsage } from "../services/dependencies";

export class InMemoryPamOrgUsageStore implements TPamOrgUsageStore {
  usage: TPamRootOrgUsage[] = [];

  async getUsageByRootOrg(): Promise<TPamRootOrgUsage[]> {
    return this.usage;
  }
}
