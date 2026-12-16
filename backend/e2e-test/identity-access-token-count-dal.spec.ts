import { afterAll, describe, expect, test } from "vitest";

import { IdentityAuthMethod, TableName, TIdentityAccessTokensInsert } from "@app/db/schemas";
import { seedData1 } from "@app/db/seed-data";
import { identityAccessTokenDALFactory } from "@app/services/identity-access-token/identity-access-token-dal";

const identityAccessTokenDAL = identityAccessTokenDALFactory(testDb);

const HOUR = 3600;
const DAY = 24 * HOUR;

describe("identityAccessTokenDAL.countActiveByIdentityAndAuthMethod", () => {
  const identityId = seedData1.machineIdentity.id;
  const tokenIds: string[] = [];

  const insertToken = async ({
    ageSeconds,
    ttl,
    maxTTL,
    period = 0,
    numUses = 0,
    numUsesLimit = 0,
    isRevoked = false
  }: {
    ageSeconds: number;
    ttl: number;
    maxTTL: number;
    period?: number;
    numUses?: number;
    numUsesLimit?: number;
    isRevoked?: boolean;
  }) => {
    const createdAt = new Date(Date.now() - ageSeconds * 1000);
    const [row] = await testDb(TableName.IdentityAccessToken)
      // The insert type omits the defaulted createdAt, but the count reads it.
      .insert({
        identityId,
        authMethod: IdentityAuthMethod.TOKEN_AUTH,
        accessTokenTTL: ttl,
        accessTokenMaxTTL: maxTTL,
        accessTokenPeriod: period,
        accessTokenNumUses: numUses,
        accessTokenNumUsesLimit: numUsesLimit,
        isAccessTokenRevoked: isRevoked,
        createdAt,
        updatedAt: createdAt
      } as TIdentityAccessTokensInsert)
      .returning("id");
    tokenIds.push(row.id);
  };

  const count = () =>
    identityAccessTokenDAL.countActiveByIdentityAndAuthMethod({
      identityId,
      authMethod: IdentityAuthMethod.TOKEN_AUTH
    });

  afterAll(async () => {
    await testDb(TableName.IdentityAccessToken).whereIn("id", tokenIds).delete();
  });

  test("counts only tokens that could still be renewed", async () => {
    // Setup
    const before = await count();
    // Past its TTL but renewable until its max TTL, so it may still be live.
    await insertToken({ ageSeconds: 2 * HOUR, ttl: HOUR, maxTTL: DAY });
    // The DB use counter is never synced from Redis, so it can't mark a token used up.
    await insertToken({ ageSeconds: 60, ttl: HOUR, maxTTL: DAY, numUses: 5, numUsesLimit: 5 });
    // Periodic tokens store a max TTL of 0 and renew forever.
    await insertToken({ ageSeconds: 30 * DAY, ttl: HOUR, maxTTL: 0, period: HOUR });
    // Past its max TTL, so it can't be renewed any more.
    await insertToken({ ageSeconds: 2 * DAY, ttl: HOUR, maxTTL: DAY });
    await insertToken({ ageSeconds: 60, ttl: HOUR, maxTTL: DAY, isRevoked: true });

    // Action
    const after = await count();

    // Assert
    expect(after - before).toBe(3);
  });
});
