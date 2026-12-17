import { InMemoryKeyStore } from "@app/domains/lib/key-store/testing/in-memory-key-store";

import {
  ALERT_CHANNEL_TEST_COOLDOWN_IN_SECONDS,
  AlertChannelTestCooldownCache
} from "./alert-channel-test-cooldown-cache";

const clock = () => {
  let now = 1_000_000;
  return {
    now: () => now,
    advance: (ms: number) => {
      now += ms;
    }
  };
};

const claim = { orgId: "org-1", actorId: "actor-1", channelType: "email" };

describe("AlertChannelTestCooldownCache", () => {
  test("should grant the first claim", async () => {
    // Setup
    const cooldown = new AlertChannelTestCooldownCache(new InMemoryKeyStore());

    // Action
    const result = await cooldown.claim(claim);

    // Assert
    expect(result).toEqual({ claimed: true });
  });

  test("should refuse a second claim with the seconds left", async () => {
    // Setup
    const time = clock();
    const cooldown = new AlertChannelTestCooldownCache(new InMemoryKeyStore(time.now));
    await cooldown.claim(claim);
    time.advance(20_000);

    // Action
    const result = await cooldown.claim(claim);

    // Assert
    expect(result).toEqual({ claimed: false, retryAfterSeconds: ALERT_CHANNEL_TEST_COOLDOWN_IN_SECONDS - 20 });
  });

  test("should grant a claim again once the window has passed", async () => {
    // Setup
    const time = clock();
    const cooldown = new AlertChannelTestCooldownCache(new InMemoryKeyStore(time.now));
    await cooldown.claim(claim);
    time.advance(ALERT_CHANNEL_TEST_COOLDOWN_IN_SECONDS * 1000);

    // Action
    const result = await cooldown.claim(claim);

    // Assert
    expect(result).toEqual({ claimed: true });
  });

  test("should keep actors and channel types apart", async () => {
    // Setup
    const cooldown = new AlertChannelTestCooldownCache(new InMemoryKeyStore());
    await cooldown.claim(claim);

    // Action
    const otherActor = await cooldown.claim({ ...claim, actorId: "actor-2" });
    const otherType = await cooldown.claim({ ...claim, channelType: "webhook" });

    // Assert
    expect(otherActor).toEqual({ claimed: true });
    expect(otherType).toEqual({ claimed: true });
  });
});
