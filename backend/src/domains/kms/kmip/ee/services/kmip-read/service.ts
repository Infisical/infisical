import { TKmipClientStore, TKmipServerStore } from "../dependencies";
import { loadKmipServer } from "../helpers/load-kmip-server";

// Lookups with no permission check, for code that runs them for its own work.
export type TKmipReadService = {
  // The server an access token was issued to, whose tokenVersion decides whether the token still works.
  getServerForToken(input: {
    kmipServerId: string;
    orgId: string;
  }): Promise<{ id: string; orgId: string; tokenVersion: number }>;
  // Clients of the org's KMS projects, leaving out projects scheduled for deletion.
  countKmipClientsForOrg(orgId: string): Promise<number>;
};

export class KmipReadService implements TKmipReadService {
  constructor(
    private readonly kmipServerStore: TKmipServerStore,
    private readonly kmipClientStore: TKmipClientStore
  ) {}

  async getServerForToken({ kmipServerId, orgId }: { kmipServerId: string; orgId: string }) {
    const kmipServer = await loadKmipServer(this.kmipServerStore, { id: kmipServerId, orgId });
    return { id: kmipServer.id, orgId: kmipServer.orgId, tokenVersion: kmipServer.tokenVersion };
  }

  async countKmipClientsForOrg(orgId: string): Promise<number> {
    return this.kmipClientStore.countInOrg(orgId);
  }
}
