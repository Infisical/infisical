import { IdentityAuthMethod } from "@app/db/schemas";

import { AccessToken, MAX_IDENTITY_ACCESS_TOKEN_TTL_SECONDS, TAccessTokenRecord } from "../models/access-token";
import { goneSaveError, staleSaveError, unreadSaveError } from "../models/row-version";
import { TAccessTokenStore, TAccessTokenWithIdentity, TIdentityStore } from "../services/dependencies";
import { nextVersion } from "./row-version";

// Reads identities through the identity store it is given, as the Postgres store joins them.
export class InMemoryAccessTokenStore implements TAccessTokenStore {
  private rows = new Map<string, TAccessTokenRecord>();

  constructor(private readonly identityStore: Pick<TIdentityStore, "findById">) {}

  async insert(token: AccessToken): Promise<void> {
    if (this.rows.has(token.id)) throw new Error(`duplicate access token ${token.id}`);
    this.rows.set(token.id, { ...token.toJSON(), version: nextVersion(null) });
  }

  async findById(tokenId: string): Promise<TAccessTokenWithIdentity | null> {
    const row = this.rows.get(tokenId);
    if (!row) return null;
    const identity = await this.identityStore.findById(row.identityId);
    if (!identity) return null;
    return { token: AccessToken.restore({ ...row }), identityOrgId: identity.orgId, identityName: identity.name };
  }

  async findForAuthMethod({
    tokenId,
    authMethod,
    activeOnly
  }: {
    tokenId: string;
    authMethod: IdentityAuthMethod;
    activeOnly?: boolean;
  }): Promise<AccessToken | null> {
    const row = this.rows.get(tokenId);
    if (!row || row.authMethod !== authMethod || (activeOnly && row.isAccessTokenRevoked)) return null;
    return AccessToken.restore({ ...row });
  }

  async countLiveForAuthMethod({ identityId, authMethod }: { identityId: string; authMethod: IdentityAuthMethod }) {
    const now = Date.now();
    return [...this.rows.values()].filter(
      (row) =>
        row.identityId === identityId &&
        row.authMethod === authMethod &&
        !row.isAccessTokenRevoked &&
        !(row.accessTokenMaxTTL > 0 && row.createdAt.getTime() + row.accessTokenMaxTTL * 1000 < now)
    ).length;
  }

  async listForAuthMethod({
    identityId,
    authMethod,
    offset,
    limit
  }: {
    identityId: string;
    authMethod: IdentityAuthMethod;
    offset: number;
    limit: number;
  }): Promise<{ tokens: AccessToken[]; totalCount: number }> {
    const matching = [...this.rows.values()]
      .filter((row) => row.identityId === identityId && row.authMethod === authMethod)
      .sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime() || b.id.localeCompare(a.id));
    return {
      tokens: matching.slice(offset, offset + limit).map((row) => AccessToken.restore({ ...row })),
      totalCount: matching.length
    };
  }

  async update(token: AccessToken): Promise<AccessToken> {
    const { name, isAccessTokenRevoked, version } = token.toJSON();
    if (version === null) throw unreadSaveError("Access token");
    const row = this.rows.get(token.id);
    if (!row) throw goneSaveError("The access token");
    if (row.version !== version) throw staleSaveError("The access token");
    const updated = { ...row, name, isAccessTokenRevoked, version: nextVersion(row.version), updatedAt: new Date() };
    this.rows.set(token.id, updated);
    return AccessToken.restore({ ...updated });
  }

  async revoke(tokenId: string): Promise<AccessToken | null> {
    const row = this.rows.get(tokenId);
    if (!row) return null;
    const updated = { ...row, isAccessTokenRevoked: true, version: nextVersion(row.version), updatedAt: new Date() };
    this.rows.set(tokenId, updated);
    return AccessToken.restore({ ...updated });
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

  async deleteExpiredBatch({ now, limit }: { now: Date; limit: number }): Promise<number> {
    const expired = [...this.rows.values()]
      .filter((row) => {
        if (row.isAccessTokenRevoked) return true;
        if (row.accessTokenNumUsesLimit > 0 && row.accessTokenNumUses >= row.accessTokenNumUsesLimit) return true;
        if (row.accessTokenTTL <= 0) return false;
        const lifetimeMs = Math.min(row.accessTokenTTL, MAX_IDENTITY_ACCESS_TOKEN_TTL_SECONDS) * 1000;
        return (row.accessTokenLastRenewedAt ?? row.createdAt).getTime() + lifetimeMs < now.getTime();
      })
      .slice(0, limit);
    expired.forEach((row) => this.rows.delete(row.id));
    return expired.length;
  }

  snapshot(): unknown {
    return new Map([...this.rows].map(([id, row]) => [id, { ...row }]));
  }

  restore(snapshot: unknown): void {
    this.rows = new Map([...(snapshot as Map<string, TAccessTokenRecord>)].map(([id, row]) => [id, { ...row }]));
  }
}
