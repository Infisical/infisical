import { IdentityAuthMethod } from "@app/db/schemas";

import { AccessToken, TAccessTokenRecord } from "../models/access-token";
import { TAccessTokenStore, TAccessTokenWithIdentity, TIdentityStore } from "../services/dependencies";

// Reads identities through the identity store it is given, as the Postgres store joins them.
export class InMemoryAccessTokenStore implements TAccessTokenStore {
  private rows = new Map<string, TAccessTokenRecord>();

  constructor(private readonly identityStore: Pick<TIdentityStore, "findById">) {}

  async insert(token: AccessToken): Promise<void> {
    if (this.rows.has(token.id)) throw new Error(`duplicate access token ${token.id}`);
    this.rows.set(token.id, token.toJSON());
  }

  async findById(tokenId: string): Promise<TAccessTokenWithIdentity | null> {
    const row = this.rows.get(tokenId);
    if (!row) return null;
    const identity = await this.identityStore.findById(row.identityId);
    if (!identity) return null;
    return { token: AccessToken.restore({ ...row }), identityOrgId: identity.orgId, identityName: identity.name };
  }

  async deleteForAuthMethod({
    identityId,
    authMethod
  }: {
    identityId: string;
    authMethod: IdentityAuthMethod;
  }): Promise<number> {
    const matching = [...this.rows.values()].filter(
      (row) => row.identityId === identityId && row.authMethod === authMethod
    );
    matching.forEach((row) => this.rows.delete(row.id));
    return matching.length;
  }

  snapshot(): unknown {
    return new Map([...this.rows].map(([id, row]) => [id, { ...row }]));
  }

  restore(snapshot: unknown): void {
    this.rows = new Map([...(snapshot as Map<string, TAccessTokenRecord>)].map(([id, row]) => [id, { ...row }]));
  }
}
