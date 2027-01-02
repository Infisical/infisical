import { emptyPamOrgUsage, TPamOrgUsage, TPamOrgUsageService } from "../services/org-usage/service";

export class FakePamOrgUsageService implements TPamOrgUsageService {
  usage: TPamOrgUsage[] = [];

  async getUsageByRootOrg(): Promise<TPamOrgUsage[]> {
    return this.usage;
  }

  // eslint-disable-next-line class-methods-use-this
  getEmptyUsage(): Omit<TPamOrgUsage, "rootOrgId"> {
    return emptyPamOrgUsage();
  }
}
