import { IdentityAuthMethod } from "@app/db/schemas";
import { TReadOptions } from "@app/domains/lib/data-access";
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

  readonly deleteOwnedOrgIdentity = notFaked("deleteOwnedOrgIdentity");

  readonly getOrgIdentityMembership = notFaked("getOrgIdentityMembership");

  readonly listOrgIdentityMemberships = notFaked("listOrgIdentityMemberships");

  readonly searchOrgIdentityMemberships = notFaked("searchOrgIdentityMemberships");

  readonly listIdentityProjectMemberships = notFaked("listIdentityProjectMemberships");

  readonly getIdentityRootOrg = notFaked("getIdentityRootOrg");

  readonly createOrgIdentity = notFaked("createOrgIdentity");

  readonly updateOrgIdentity = notFaked("updateOrgIdentity");

  readonly deleteOrgIdentity = notFaked("deleteOrgIdentity");

  readonly getOrgIdentity = notFaked("getOrgIdentity");

  readonly listOrgIdentities = notFaked("listOrgIdentities");

  readonly searchIdentities = notFaked("searchIdentities");

  readonly countIdentities = notFaked("countIdentities");

  readonly findIdentityMembership = notFaked("findIdentityMembership");

  readonly pageIdentityMemberships = notFaked("pageIdentityMemberships");

  readonly listAvailableIdentities = notFaked("listAvailableIdentities");

  readonly listProjectIdentityMembers = notFaked("listProjectIdentityMembers");

  readonly countProjectIdentityMembers = notFaked("countProjectIdentityMembers");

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

  readonly countSecretManagerProjectIdentities = notFaked("countSecretManagerProjectIdentities");

  within(tx: TTransaction): TIdentityTransaction {
    return {
      findById: async (identityId) => this.identityStore.findById(identityId),
      createIdentity: async (input) => {
        const identity = Identity.create(input);
        await this.identityStore.insert(identity);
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
