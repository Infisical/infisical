import { IdentityAuthMethod } from "@app/db/schemas";
import { TReadOptions } from "@app/domains/lib/data-access";
import { EntityNotFoundError } from "@app/domains/lib/errors";
import { TTransaction } from "@app/domains/lib/transactions";

import { Identity } from "../models/identity";
import { TIdentityNameSearch, TIdentityService, TIdentityTransaction } from "../services/dependencies";
import { FakeAccessTokenService } from "./fake-access-token-service";
import { InMemoryIdentityStore } from "./in-memory-identity-store";

const notFaked = (method: string) => async (): Promise<never> => {
  throw new Error(`FakeIdentityService fakes only the cross-domain surface; test ${method} with IdentityService`);
};

// Identities live in the in-memory store it is given; Token Auth tokens go through the fake access token service. The
// router-facing CRUD is not faked: no other domain calls it.
export class FakeIdentityService implements TIdentityService {
  readonly createOrgIdentityMembership = notFaked("createOrgIdentityMembership");

  readonly updateOrgIdentityMembership = notFaked("updateOrgIdentityMembership");

  readonly setOrgIdentityDisabled = notFaked("setOrgIdentityDisabled");

  readonly deleteOwnedOrgIdentity = notFaked("deleteOwnedOrgIdentity");

  readonly getIdentityRootOrg = notFaked("getIdentityRootOrg");

  readonly createOrgIdentity = notFaked("createOrgIdentity");

  readonly updateOrgIdentity = notFaked("updateOrgIdentity");

  readonly deleteOrgIdentity = notFaked("deleteOrgIdentity");

  readonly getOrgIdentity = notFaked("getOrgIdentity");

  readonly listOrgIdentities = notFaked("listOrgIdentities");

  readonly findIdentityMembership = notFaked("findIdentityMembership");

  readonly listAvailableIdentities = notFaked("listAvailableIdentities");

  readonly listIdentityFacts = notFaked("listIdentityFacts");

  readonly listIdentityAuthMethods = notFaked("listIdentityAuthMethods");

  readonly withLockedAuthMethods = notFaked("withLockedAuthMethods");

  // identityId -> the Token Auth policy attachTokenAuth gave it.
  readonly tokenAuths = new Map<string, unknown>();

  constructor(
    readonly identityStore: InMemoryIdentityStore = new InMemoryIdentityStore(),
    readonly accessTokenService: FakeAccessTokenService = new FakeAccessTokenService()
  ) {}

  async findById(identityId: string, options?: TReadOptions): Promise<Identity | null> {
    void options;
    return this.identityStore.findById(identityId);
  }

  async findByIds(identityIds: string[]): Promise<Identity[]> {
    return this.identityStore.findByIds(identityIds);
  }

  async searchByName(input: TIdentityNameSearch): Promise<{ identities: Identity[]; total: number }> {
    return this.identityStore.searchByName(input);
  }

  within(tx: TTransaction): TIdentityTransaction {
    return {
      findById: async (identityId) => this.identityStore.findById(identityId),
      createIdentity: async (input) => {
        const identity = Identity.create(input);
        await this.identityStore.insert(identity);
        return identity;
      },
      createProjectIdentity: async ({ orgId, projectId, name }) => {
        const identity = Identity.create({ name, orgId, projectId });
        await this.identityStore.insert(identity);
        return identity;
      },
      renameIdentity: async ({ identityId, name }) => {
        const identity = await this.identityStore.findById(identityId);
        if (!identity) throw new EntityNotFoundError({ message: `Identity with ID '${identityId}' not found` });
        identity.rename(name);
        await this.identityStore.update(identity);
        return identity;
      },
      attachTokenAuth: async ({ identity, policy, tokenName, orgId, rootOrgId, parentOrgId }) => {
        this.tokenAuths.set(identity.id, policy.toJSON());
        return this.accessTokenService.within(tx).issuePersisted({
          identityId: identity.id,
          identityName: identity.name,
          authMethod: IdentityAuthMethod.TOKEN_AUTH,
          orgId,
          rootOrgId,
          parentOrgId,
          subOrganizationId: null,
          policy,
          name: tokenName
        });
      }
    };
  }
}
