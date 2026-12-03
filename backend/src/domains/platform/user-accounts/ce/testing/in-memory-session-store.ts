import { randomUUID } from "node:crypto";

import { TAuthTokenSessions } from "@app/db/schemas";

import { Session } from "../models/session";
import { TSessionDevice, TSessionKey, TSessionStore } from "../services/dependencies";

export class InMemorySessionStore implements TSessionStore {
  private rows: TAuthTokenSessions[] = [];

  // Whether the OAuth Server recorded the session as an MCP connection. Postgres reads its table; here a test or
  // buildOauthServer links its store.
  private isMcpSession: ((sessionId: string) => boolean) | null = null;

  private static matches(row: TAuthTokenSessions, { id, userId }: TSessionKey) {
    return row.id === id && row.userId === userId;
  }

  async findById(key: TSessionKey): Promise<Session | null> {
    const row = this.rows.find((candidate) => InMemorySessionStore.matches(candidate, key));
    return row ? Session.restore(row) : null;
  }

  async findByDevice({
    userId,
    ip,
    userAgent,
    skipMcpSessions = false
  }: TSessionDevice & { skipMcpSessions?: boolean }): Promise<Session | null> {
    const row = this.rows.find(
      (candidate) =>
        candidate.userId === userId &&
        candidate.ip === ip &&
        candidate.userAgent === userAgent &&
        !(skipMcpSessions && this.isMcpSession?.(candidate.id))
    );
    return row ? Session.restore(row) : null;
  }

  async listByUser(userId: string): Promise<Session[]> {
    return this.rows
      .filter((row) => row.userId === userId)
      .sort((a, b) => b.lastUsed.getTime() - a.lastUsed.getTime())
      .map((row) => Session.restore(row));
  }

  async insert({ userId, ip, userAgent }: TSessionDevice): Promise<Session> {
    const now = new Date();
    const row: TAuthTokenSessions = {
      id: randomUUID(),
      userId,
      ip,
      userAgent,
      accessVersion: 1,
      refreshVersion: 1,
      lastUsed: now,
      createdAt: now,
      updatedAt: now
    };
    this.rows.push(row);
    return Session.restore(row);
  }

  async bumpVersions(key: TSessionKey): Promise<Session | null> {
    const row = this.rows.find((candidate) => InMemorySessionStore.matches(candidate, key));
    if (!row) return null;
    row.accessVersion += 1;
    row.refreshVersion += 1;
    return Session.restore(row);
  }

  async advanceRefreshVersion({
    expectedRefreshVersion,
    ...key
  }: TSessionKey & { expectedRefreshVersion: number }): Promise<{ id: string; refreshVersion: number } | null> {
    const row = this.rows.find((candidate) => InMemorySessionStore.matches(candidate, key));
    if (!row || row.refreshVersion !== expectedRefreshVersion) return null;
    row.refreshVersion += 1;
    row.lastUsed = new Date();
    return { id: row.id, refreshVersion: row.refreshVersion };
  }

  async delete({ userId, id }: { userId: string; id?: string }): Promise<Session[]> {
    const removed = this.rows.filter((row) => row.userId === userId && (!id || row.id === id));
    this.rows = this.rows.filter((row) => !removed.includes(row));
    return removed.map((row) => Session.restore(row));
  }

  async deleteByUserAgent(userAgent: string): Promise<Session[]> {
    const removed = this.rows.filter((row) => row.userAgent === userAgent);
    this.rows = this.rows.filter((row) => !removed.includes(row));
    return removed.map((row) => Session.restore(row));
  }

  async markUsed(id: string, staleBefore: Date): Promise<void> {
    const row = this.rows.find((candidate) => candidate.id === id);
    if (row && row.lastUsed < staleBefore) row.lastUsed = new Date();
  }

  linkMcpSessions(isMcpSession: (sessionId: string) => boolean): void {
    this.isMcpSession = isMcpSession;
  }

  // The session's row as Postgres holds it, for stores in other domains' tests that join auth_token_sessions.
  findRow(id: string): TAuthTokenSessions | null {
    const row = this.rows.find((candidate) => candidate.id === id);
    return row ? { ...row } : null;
  }

  // A session used at this time, for ordering tests.
  touch(id: string, lastUsed: Date): void {
    const row = this.rows.find((candidate) => candidate.id === id);
    if (row) row.lastUsed = lastUsed;
  }

  snapshot(): unknown {
    return this.rows.map((row) => ({ ...row }));
  }

  restore(snapshot: unknown): void {
    this.rows = (snapshot as TAuthTokenSessions[]).map((row) => ({ ...row }));
  }
}
