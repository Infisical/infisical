import { IdentityAuthMethod } from "@app/db/schemas";
import { TTransactionRunner } from "@app/domains/lib/transactions";

import { IDENTITY_DISABLED_SCOPE, RevocationMarker } from "../../models/revocation-marker";
import {
  TAccessTokenSigner,
  TAccessTokenTransaction,
  TIssueAccessTokenInput,
  TIssuedAccessToken,
  TMachineIdentitiesStores
} from "../dependencies";
import { planAccessTokenIssuance } from "./issuance";

export class AccessTokenTransaction implements TAccessTokenTransaction {
  constructor(
    private readonly transactionRunner: TTransactionRunner<TMachineIdentitiesStores>,
    private readonly signer: TAccessTokenSigner,
    private readonly maxTokenAgeSeconds: number
  ) {}

  async issuePersisted({
    name,
    ...input
  }: TIssueAccessTokenInput & { name: string | null }): Promise<TIssuedAccessToken> {
    const { token, claims, ttl } = planAccessTokenIssuance(input, { name, ceilingSeconds: this.maxTokenAgeSeconds });
    await this.transactionRunner.run(({ stores }) => stores.accessTokenStore.insert(token));
    return { accessToken: this.signer.sign(claims, ttl), identityAccessToken: token };
  }

  async insertIdentityRevocation(identityId: string): Promise<void> {
    await this.transactionRunner.run(({ stores }) =>
      stores.revocationStore.insert(
        RevocationMarker.forIdentity({ identityId, maxTokenAgeSeconds: this.maxTokenAgeSeconds })
      )
    );
  }

  async insertOrgMembershipRevocation({ identityId, orgId }: { identityId: string; orgId: string }): Promise<void> {
    await this.insertScoped(identityId, orgId);
  }

  async removeOrgMembershipRevocations({ identityId, orgId }: { identityId: string; orgId: string }): Promise<void> {
    await this.transactionRunner.run(({ stores }) =>
      stores.revocationStore.deleteByScope({ identityId, scope: orgId })
    );
  }

  async insertAuthMethodRevocation({
    identityId,
    authMethod
  }: {
    identityId: string;
    authMethod: IdentityAuthMethod;
  }): Promise<void> {
    await this.insertScoped(identityId, authMethod);
  }

  async insertIdentityDisabledRevocation(identityId: string): Promise<void> {
    await this.transactionRunner.run(({ stores }) =>
      stores.revocationStore.insert(
        RevocationMarker.forDisabledIdentity({ identityId, maxTokenAgeSeconds: this.maxTokenAgeSeconds })
      )
    );
  }

  async removeIdentityDisabledRevocations(identityId: string): Promise<void> {
    await this.transactionRunner.run(({ stores }) =>
      stores.revocationStore.deleteByScope({ identityId, scope: IDENTITY_DISABLED_SCOPE })
    );
  }

  private async insertScoped(identityId: string, scope: string): Promise<void> {
    await this.transactionRunner.run(({ stores }) =>
      stores.revocationStore.insert(
        RevocationMarker.forScope({ identityId, scope, maxTokenAgeSeconds: this.maxTokenAgeSeconds })
      )
    );
  }
}
