import { TOidcConfigStore } from "../dependencies";

export type TOidcService = {
  // Whether the org's active OIDC config syncs group memberships from the identity provider, in which case members
  // are added to and removed from its groups only there.
  managesGroupMemberships(orgId: string): Promise<boolean>;
};

export class OidcService implements TOidcService {
  constructor(private readonly oidcConfigStore: TOidcConfigStore) {}

  async managesGroupMemberships(orgId: string): Promise<boolean> {
    const config = await this.oidcConfigStore.findActiveByOrgId(orgId);
    return Boolean(config?.managesGroupMemberships);
  }
}
