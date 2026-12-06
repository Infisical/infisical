import { IdentityAuthMethod } from "@app/db/schemas";
import { TReadOptions } from "@app/domains/lib/data-access";
import { TTransaction } from "@app/domains/lib/transactions";

import { Identity } from "../models/identity";
import { TIdentityService, TIdentityTransaction } from "../services/dependencies";
import { FakeAccessTokenService } from "./fake-access-token-service";
import { InMemoryIdentityStore } from "./in-memory-identity-store";

// Identities live in the in-memory store it is given; Token Auth tokens go through the fake access token service.
export class FakeIdentityService implements TIdentityService {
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

  within(tx: TTransaction): TIdentityTransaction {
    return {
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
