import { TScimTokens } from "@app/db/schemas";
import { isUuidV4 } from "@app/lib/validator/validate-uuid";

import { ScimToken } from "../models/scim-token";
import { TExpiringScimToken, TScimTokenStore } from "../services/dependencies";

const DAY_MS = 86400 * 1000;
const WEEK_MS = 7 * DAY_MS;

type TOrg = { name: string; adminEmails: string[] };

export class InMemoryScimTokenStore implements TScimTokenStore {
  private rows: TScimTokens[] = [];

  // Stands in for the org name and accepted admins the expiry listing joins.
  private readonly orgs = new Map<string, TOrg>();

  constructor(private readonly now: () => number = Date.now) {}

  addOrg(orgId: string, org: TOrg): void {
    this.orgs.set(orgId, { name: org.name, adminEmails: [...org.adminEmails] });
  }

  async findById(id: string): Promise<ScimToken | null> {
    if (!isUuidV4(id)) return null;
    const row = this.rows.find((candidate) => candidate.id === id);
    return row ? ScimToken.restore(row) : null;
  }

  async listByOrgId(orgId: string): Promise<ScimToken[]> {
    return this.rows.filter((row) => row.orgId === orgId).map((row) => ScimToken.restore(row));
  }

  async listExpiring({ limit, offset }: { limit: number; offset: number }): Promise<TExpiringScimToken[]> {
    const now = this.now();
    return this.rows
      .flatMap((row) => {
        const org = this.orgs.get(row.orgId);
        const expiresAt = row.createdAt.getTime() + row.ttlDays * DAY_MS;
        const expiring = row.ttlDays > 0 && expiresAt < now + WEEK_MS && expiresAt > now;
        if (!expiring || row.expiryNotificationSent || !org?.adminEmails.length) return [];
        return [
          {
            id: row.id,
            ttlDays: row.ttlDays,
            description: row.description,
            orgId: row.orgId,
            createdAt: row.createdAt,
            orgName: org.name,
            adminEmails: [...org.adminEmails]
          }
        ];
      })
      .slice(offset, offset + limit);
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
