import { randomUUID } from "node:crypto";

import { TAuthTokens } from "@app/db/schemas";

import { OneTimeToken } from "../models/one-time-token";
import { TNewOneTimeToken, TOneTimeTokenKey, TOneTimeTokenStore } from "../services/dependencies";

export class InMemoryOneTimeTokenStore implements TOneTimeTokenStore {
  private rows: TAuthTokens[] = [];

  private static matches(row: TAuthTokens, { type, userId, orgId }: TOneTimeTokenKey) {
    return row.type === type && row.userId === userId && (row.orgId ?? null) === orgId;
  }

  async find(key: TOneTimeTokenKey): Promise<OneTimeToken | null> {
    const row = this.rows.find((candidate) => InMemoryOneTimeTokenStore.matches(candidate, key));
    return row ? OneTimeToken.restore(row) : null;
  }

  async insertMany(tokens: TNewOneTimeToken[]): Promise<void> {
    const now = new Date();
    this.rows.push(
      ...tokens.map(({ type, userId, orgId, tokenHash, expiresAt, triesLeft, aliasId, payload }) => ({
        id: randomUUID(),
        type,
        userId,
        orgId,
        tokenHash,
        expiresAt,
        triesLeft: triesLeft ?? null,
        aliasId: aliasId ?? null,
        payload: payload ?? null,
        phoneNumber: null,
        createdAt: now,
        updatedAt: now
      }))
    );
  }

  async delete(key: TOneTimeTokenKey): Promise<OneTimeToken[]> {
    const removed = this.rows.filter((row) => InMemoryOneTimeTokenStore.matches(row, key));
    this.rows = this.rows.filter((row) => !removed.includes(row));
    return removed.map((row) => OneTimeToken.restore(row));
  }

  async deleteMany(keys: (TOneTimeTokenKey & { orgId: string })[]): Promise<void> {
    this.rows = this.rows.filter((row) => !keys.some((key) => InMemoryOneTimeTokenStore.matches(row, key)));
  }

  async decrementTries(key: TOneTimeTokenKey): Promise<void> {
    this.rows
      .filter((row) => InMemoryOneTimeTokenStore.matches(row, key))
      .forEach((row) => {
        // eslint-disable-next-line no-param-reassign
        if (typeof row.triesLeft === "number") row.triesLeft -= 1;
      });
  }

  // Moves a token's expiry, so tests don't wait on the clock.
  expire(key: TOneTimeTokenKey): void {
    this.rows
      .filter((row) => InMemoryOneTimeTokenStore.matches(row, key))
      .forEach((row) => {
        // eslint-disable-next-line no-param-reassign
        row.expiresAt = new Date(Date.now() - 1000);
      });
  }

  count(): number {
    return this.rows.length;
  }

  snapshot(): unknown {
    return this.rows.map((row) => ({ ...row }));
  }

  restore(snapshot: unknown): void {
    this.rows = (snapshot as TAuthTokens[]).map((row) => ({ ...row }));
  }
}
