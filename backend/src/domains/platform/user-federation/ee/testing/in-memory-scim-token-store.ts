import { TScimTokens } from "@app/db/schemas";
import { isUuidV4 } from "@app/lib/validator/validate-uuid";

import { ScimToken } from "../models/scim-token";
import { TScimTokenStore } from "../services/dependencies";

const DAY_MS = 86400 * 1000;
const WEEK_MS = 7 * DAY_MS;

export class InMemoryScimTokenStore implements TScimTokenStore {
  private rows: TScimTokens[] = [];

  constructor(private readonly now: () => number = Date.now) {}

  async findById(id: string): Promise<ScimToken | null> {
    if (!isUuidV4(id)) return null;
    const row = this.rows.find((candidate) => candidate.id === id);
    return row ? ScimToken.restore(row) : null;
  }

  async listByOrgId(orgId: string): Promise<ScimToken[]> {
    return this.rows.filter((row) => row.orgId === orgId).map((row) => ScimToken.restore(row));
  }

  private readonly rootOrgOf = new Map<string, string>();

  // Places an org under a root org; an org never placed is its own root.
  placeOrg(orgId: string, rootOrgId: string): void {
    this.rootOrgOf.set(orgId, rootOrgId);
  }

  async countInOrgTree(rootOrgId: string): Promise<number> {
    return this.rows.filter((row) => (this.rootOrgOf.get(row.orgId) ?? row.orgId) === rootOrgId).length;
  }

  async listExpiring({ limit, offset }: { limit: number; offset: number }): Promise<ScimToken[]> {
    const now = this.now();
    return this.rows
      .filter((row) => {
        const expiresAt = row.createdAt.getTime() + row.ttlDays * DAY_MS;
        return row.ttlDays > 0 && expiresAt < now + WEEK_MS && expiresAt > now && !row.expiryNotificationSent;
      })
      .sort((a, b) => (a.id < b.id ? -1 : Number(a.id > b.id)))
      .slice(offset, offset + limit)
      .map((row) => ScimToken.restore(row));
  }

  async insert(token: ScimToken): Promise<ScimToken> {
    this.rows.push(token.toJSON());
    return ScimToken.restore(token.toJSON());
  }

  async markExpiryNotified(ids: string[]): Promise<void> {
    this.rows
      .filter((row) => ids.includes(row.id))
      .forEach((row) => Object.assign(row, { expiryNotificationSent: true }));
  }

  async delete(id: string): Promise<ScimToken | null> {
    const row = this.rows.find((candidate) => candidate.id === id);
    this.rows = this.rows.filter((candidate) => candidate.id !== id);
    return row ? ScimToken.restore(row) : null;
  }

  snapshot(): unknown {
    return this.rows.map((row) => ({ ...row }));
  }

  restore(snapshot: unknown): void {
    this.rows = (snapshot as TScimTokens[]).map((row) => ({ ...row }));
  }
}
