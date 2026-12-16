import { isUuidV4 } from "@app/lib/validator/validate-uuid";

import { OauthClient, TOauthClientRecord } from "../models/oauth-client";
import { TOauthClientStore } from "../services/dependencies";

export class InMemoryOauthClientStore implements TOauthClientStore {
  private rows: TOauthClientRecord[] = [];

  async findByClientId(clientId: string): Promise<OauthClient | null> {
    const row = this.rows.find((candidate) => candidate.clientId === clientId);
    return row ? OauthClient.restore(row) : null;
  }

  async findByIdInOrg(id: string, orgId: string): Promise<OauthClient | null> {
    if (!isUuidV4(id)) return null;
    const row = this.rows.find((candidate) => candidate.id === id && candidate.orgId === orgId);
    return row ? OauthClient.restore(row) : null;
  }

  async listByOrgId(orgId: string): Promise<OauthClient[]> {
    return this.rows.filter((row) => row.orgId === orgId).map((row) => OauthClient.restore(row));
  }

  private readonly rootOrgOf = new Map<string, string>();

  // Places an org under a root org; an org never placed is its own root.
  placeOrg(orgId: string, rootOrgId: string): void {
    this.rootOrgOf.set(orgId, rootOrgId);
  }

  async countInOrgTree(rootOrgId: string): Promise<number> {
    return this.rows.filter((row) => (this.rootOrgOf.get(row.orgId) ?? row.orgId) === rootOrgId).length;
  }

  async insert(client: OauthClient): Promise<OauthClient> {
    this.rows.push(client.toJSON());
    return OauthClient.restore(client.toJSON());
  }

  async saveConfiguration(client: OauthClient): Promise<OauthClient | null> {
    const {
      name,
      description,
      grantTypes,
      redirectUris,
      requirePkce,
      accessTokenTTL,
      tokenExchangeAudience,
      tokenExchangeIdpSatisfiesMfa
    } = client.toJSON();
    return this.update(client.id, {
      name,
      description,
      grantTypes,
      redirectUris,
      requirePkce,
      accessTokenTTL,
      tokenExchangeAudience,
      tokenExchangeIdpSatisfiesMfa
    });
  }

  async saveSecret(client: OauthClient): Promise<OauthClient | null> {
    const { clientSecretHash, clientSecretPrefix } = client.toJSON();
    return this.update(client.id, { clientSecretHash, clientSecretPrefix });
  }

  async delete(id: string): Promise<OauthClient | null> {
    const row = this.rows.find((candidate) => candidate.id === id);
    if (!row) return null;
    this.rows = this.rows.filter((candidate) => candidate !== row);
    return OauthClient.restore(row);
  }

  async findForUpdate(id: string): Promise<OauthClient | null> {
    const row = this.rows.find((candidate) => candidate.id === id);
    return row ? OauthClient.restore(row) : null;
  }

  snapshot(): unknown {
    return this.rows.map((row) => ({ ...row }));
  }

  restore(snapshot: unknown): void {
    this.rows = (snapshot as TOauthClientRecord[]).map((row) => ({ ...row }));
  }

  private update(id: string, columns: Partial<TOauthClientRecord>): OauthClient | null {
    const row = this.rows.find((candidate) => candidate.id === id);
    if (!row) return null;
    Object.assign(row, columns, { updatedAt: new Date() });
    return OauthClient.restore(row);
  }
}
