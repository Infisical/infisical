import { TGoogleSsoLogins } from "../services/dependencies";

// What User Federation registers: the root orgs a Google session selected, in order.
export class FakeGoogleSsoLogins implements TGoogleSsoLogins {
  readonly rootOrgIds: string[] = [];

  async recordGoogleSsoLogin(rootOrgId: string): Promise<void> {
    this.rootOrgIds.push(rootOrgId);
  }
}
