import { randomUUID } from "node:crypto";

import { QuotaExceededError, RuleViolationError } from "@app/domains/lib/errors";
import { InMemoryKeyStore } from "@app/domains/lib/key-store/testing/in-memory-key-store";
import { KeyStorePrefixes } from "@app/keystore/keystore";

import { InviteQuota } from "../models/invite-quota";
import { InviteQuotaCache } from "./invite-quota-cache";

const arrange = () => {
  const keyStore = new InMemoryKeyStore();
  const orgId = randomUUID();
  return { keyStore, cache: new InviteQuotaCache(keyStore), orgId, quota: InviteQuota.today(orgId) };
};

describe("InviteQuotaCache", () => {
  test("should admit a free org up to the daily limit", async () => {
    // Setup
    const { cache, quota } = arrange();

    // Action
    const first = await cache.reserve(quota, InviteQuota.dailyLimit - 1);
    const last = await cache.reserve(quota, 1);

    // Assert
    expect([first, last]).toEqual([true, true]);
    expect(await cache.findUsed(quota)).toBe(InviteQuota.dailyLimit);
  });

  test("should refuse the reservation that would pass the limit and count nothing for it", async () => {
    // Setup
    const { cache, quota } = arrange();
    await cache.reserve(quota, InviteQuota.dailyLimit - 3);

    // Action
    const refused = await cache.reserve(quota, 5);

    // Assert
    expect(refused).toBe(false);
    expect(await cache.findUsed(quota)).toBe(InviteQuota.dailyLimit - 3);
    expect(InviteQuota.exceeded(await cache.findUsed(quota)).message).toContain("has 3 left today");
  });

  test("should start a new count on the next UTC day", async () => {
    // Setup
    const { cache, orgId } = arrange();
    const today = InviteQuota.today(orgId, new Date("2026-03-01T23:59:00Z"));
    const tomorrow = InviteQuota.today(orgId, new Date("2026-03-02T00:01:00Z"));
    await cache.reserve(today, InviteQuota.dailyLimit);

    // Action
    const refusedToday = await cache.reserve(today, 1);
    const admittedTomorrow = await cache.reserve(tomorrow, 1);

    // Assert
    expect(refusedToday).toBe(false);
    expect(admittedTomorrow).toBe(true);
  });

  test("should give a released reservation back to the day's budget, in whole or in part", async () => {
    // Setup
    const { cache, quota } = arrange();
    await cache.reserve(quota, InviteQuota.dailyLimit - 10);
    await cache.reserve(quota, 10);

    // Action
    await cache.release(quota, 10);
    const whole = await cache.findUsed(quota);
    await cache.reserve(quota, 4);
    await cache.release(quota, 3);

    // Assert
    expect(whole).toBe(InviteQuota.dailyLimit - 10);
    expect(await cache.findUsed(quota)).toBe(InviteQuota.dailyLimit - 9);
  });

  test("should keep the legacy key and its two day expiry", async () => {
    // Setup
    const { cache, keyStore, quota, orgId } = arrange();

    // Action
    await cache.reserve(quota, 1);

    // Assert
    expect(await keyStore.getItemPrimary(KeyStorePrefixes.OrgInviteDailyCount(orgId, quota.day))).toBe("1");
    expect(await keyStore.ttl(KeyStorePrefixes.OrgInviteDailyCount(orgId, quota.day))).toBe(2 * 24 * 60 * 60);
  });
});

describe("InviteQuota", () => {
  test("should name the UTC day it counts", () => {
    // Action
    const quota = InviteQuota.today("org", new Date("2026-03-01T23:59:00-05:00"));

    // Assert
    expect(quota.day).toBe("2026-03-02");
  });

  test("should tell a full org to wait for the next day and a nearly full one how many it has left", () => {
    // Action
    const full = InviteQuota.exceeded(InviteQuota.dailyLimit);
    const nearlyFull = InviteQuota.exceeded(InviteQuota.dailyLimit - 2);

    // Assert
    expect(full).toBeInstanceOf(QuotaExceededError);
    expect(full.message).toBe(
      "Organizations on the free plan can send up to 50 invitations per day, and this organization has sent all of today's. Try again after 00:00 UTC, or upgrade your plan to remove the limit."
    );
    expect(nearlyFull.message).toBe(
      "Organizations on the free plan can send up to 50 invitations per day. This organization has 2 left today, so invite at most 2 more people, or upgrade your plan to remove the limit."
    );
  });

  test("should allow ten new members at once and refuse eleven", () => {
    // Action
    const eleven = () => InviteQuota.assertInviteSize(11);

    // Assert
    expect(() => InviteQuota.assertInviteSize(10)).not.toThrow();
    expect(eleven).toThrow(RuleViolationError);
    expect(eleven).toThrow("You can invite up to 10 new members at a time.");
  });
});
