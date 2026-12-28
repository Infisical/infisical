import { AuthorizationClient } from "../models/authorization-client";
import {
  OauthAuthorization,
  OauthAuthorizationResource,
  TOauthAuthorizationRecord
} from "../models/oauth-authorization";
import { TOauthConnectionView, TOauthAuthorizationStore } from "../services/dependencies";

// The other domains' rows Postgres joins, which a test hands in from its own in-memory stores.
export type TOauthAuthorizationJoins = {
  findSession(
    sessionId: string
  ): Promise<{ userId: string; userAgent: string | null; createdAt: Date; lastUsed: Date } | null>;
  findUser(userId: string): Promise<{
    id: string;
    email: string | null;
    username: string;
    firstName: string | null;
    lastName: string | null;
  } | null>;
  orgExists(orgId: string): Promise<boolean>;
};

const matches = (value: string | null | undefined, search: string) =>
  Boolean(value?.toLowerCase().includes(search.toLowerCase()));

export class InMemoryOauthAuthorizationStore implements TOauthAuthorizationStore {
  private rows: TOauthAuthorizationRecord[] = [];

  constructor(private readonly joins: TOauthAuthorizationJoins) {}

  async insert(authorization: OauthAuthorization): Promise<void> {
    const row = authorization.toJSON();
    if (this.rows.some((existing) => existing.sessionId === row.sessionId)) {
      throw new Error(`Duplicate oauth_authorizations row for session '${row.sessionId}'`);
    }
    if (!(await this.references(row))) {
      throw new Error(`oauth_authorizations row for session '${row.sessionId}' names a missing session or org`);
    }
    this.rows.push(row);
  }

  async insertIfMissing(authorization: OauthAuthorization): Promise<boolean> {
    const row = authorization.toJSON();
    if (!(await this.references(row))) return false;
    if (!this.rows.some((existing) => existing.sessionId === row.sessionId)) this.rows.push(row);
    return true;
  }

  async findByOrg({
    orgId,
    resource,
    search,
    offset,
    limit
  }: {
    orgId: string;
    resource: OauthAuthorizationResource;
    search?: string;
    offset: number;
    limit: number;
  }): Promise<{ authorizations: TOauthConnectionView[]; totalCount: number }> {
    const joined = await this.joinAll(this.rows.filter((row) => row.orgId === orgId && row.resource === resource));
    const found = search
      ? joined.filter(
          (row) =>
            matches(row.email, search) ||
            matches(row.username, search) ||
            matches([row.firstName, row.lastName].filter((part) => part !== null).join(" "), search) ||
            matches(row.clientName, search) ||
            matches(AuthorizationClient.clientIdFromSessionUserAgent(row.sessionUserAgent), search)
        )
      : joined;
    const sorted = found.sort(
      (a, b) => b.lastUsedAt.getTime() - a.lastUsedAt.getTime() || (a.id < b.id ? -1 : Number(a.id > b.id))
    );
    return { authorizations: sorted.slice(offset, offset + limit), totalCount: sorted.length };
  }

  async findOneInOrg({
    orgId,
    sessionId,
    resource
  }: {
    orgId: string;
    sessionId: string;
    resource: OauthAuthorizationResource;
  }): Promise<OauthAuthorization | null> {
    const row = this.rows.find(
      (candidate) => candidate.orgId === orgId && candidate.sessionId === sessionId && candidate.resource === resource
    );
    // A row whose session is gone has cascaded away in Postgres.
    return row && (await this.joins.findSession(row.sessionId)) ? OauthAuthorization.restore(row) : null;
  }

  async findBySessionId(sessionId: string): Promise<OauthAuthorization | null> {
    const row = this.rows.find((candidate) => candidate.sessionId === sessionId);
    // A row whose session is gone has cascaded away in Postgres.
    return row && (await this.joins.findSession(row.sessionId)) ? OauthAuthorization.restore(row) : null;
  }

  async listRecordedSessionIds(sessionIds: string[]): Promise<string[]> {
    const wanted = new Set(sessionIds);
    return this.rows.filter((row) => wanted.has(row.sessionId)).map((row) => row.sessionId);
  }

  snapshot(): unknown {
    return this.rows.map((row) => ({ ...row, scopes: [...row.scopes] }));
  }

  restore(snapshot: unknown): void {
    this.rows = (snapshot as TOauthAuthorizationRecord[]).map((row) => ({ ...row, scopes: [...row.scopes] }));
  }

  private async references({ sessionId, orgId }: TOauthAuthorizationRecord): Promise<boolean> {
    return Boolean(await this.joins.findSession(sessionId)) && (await this.joins.orgExists(orgId));
  }

  // A row whose session is gone has cascaded away in Postgres, so it is left out here.
  private async joinAll(rows: TOauthAuthorizationRecord[]): Promise<TOauthConnectionView[]> {
    const joined = await Promise.all(
      rows.map(async (row): Promise<TOauthConnectionView | null> => {
        const session = await this.joins.findSession(row.sessionId);
        const user = session ? await this.joins.findUser(session.userId) : null;
        if (!session || !user) return null;
        return {
          id: row.sessionId,
          clientName: row.clientName,
          scopes: [...row.scopes],
          sessionUserAgent: session.userAgent,
          createdAt: session.createdAt,
          lastUsedAt: session.lastUsed,
          userId: user.id,
          email: user.email,
          username: user.username,
          firstName: user.firstName,
          lastName: user.lastName
        };
      })
    );
    return joined.filter((row): row is TOauthConnectionView => row !== null);
  }
}
