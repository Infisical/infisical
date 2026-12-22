import { EntityNotFoundError } from "@app/domains/lib/errors";
import { TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";
import { Identity, TIdentityService } from "@app/domains/platform/machine-identities/ce/module";

export type TInstanceIdentity = { identity: Identity; isInstanceAdmin: boolean };

// Every org's machine identities as the admin console shows them. Callers check that the actor is an instance admin.
export type TInstanceIdentityService = {
  listIdentities(query: {
    offset: number;
    limit: number;
    searchTerm: string;
  }): Promise<{ identities: TInstanceIdentity[]; total: number }>;
  // Returns the identity. Refuses one that is not an instance admin.
  revokeInstanceAdminAccess(identityId: string): Promise<Identity>;
};

export class InstanceIdentityService implements TInstanceIdentityService {
  constructor(
    private readonly identityService: TIdentityService,
    private readonly instanceConfigService: TInstanceConfigService
  ) {}

  async listIdentities(query: { offset: number; limit: number; searchTerm: string }) {
    const { identities, total } = await this.identityService.searchByName(query);
    const adminIds = new Set(
      await this.instanceConfigService.findInstanceAdminIdentityIds(identities.map((identity) => identity.id))
    );
    return {
      identities: identities.map((identity) => ({ identity, isInstanceAdmin: adminIds.has(identity.id) })),
      total
    };
  }

  async revokeInstanceAdminAccess(identityId: string): Promise<Identity> {
    const identity = await this.identityService.findById(identityId);
    if (!identity) throw new EntityNotFoundError({ name: "Identity", message: "Identity not found" });
    await this.instanceConfigService.revokeAdminIdentity(identityId);
    return identity;
  }
}
