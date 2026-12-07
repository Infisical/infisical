import { randomUUID } from "node:crypto";

import { InMemoryKeyStore } from "@app/domains/lib/key-store/testing/in-memory-key-store";

import { AlertRecipientSweepCursorCache } from "./alert-recipient-sweep-cursor-cache";

const KEY = "alert-recipient-sweep-cursor";

const setup = () => {
  let now = 1_000_000;
  const keyStore = new InMemoryKeyStore(() => now);
  return {
    keyStore,
    cursor: new AlertRecipientSweepCursorCache(keyStore),
    advance: (ms: number) => {
      now += ms;
    }
  };
};

describe("AlertRecipientSweepCursorCache", () => {
  test("should load nothing before a position is saved", async () => {
    // Setup
    const { cursor } = setup();

    // Action
    const loaded = await cursor.load();

    // Assert
    expect(loaded).toBeUndefined();
  });

  test("should load the position it saved", async () => {
    // Setup
    const { cursor } = setup();
    const position = { channelId: randomUUID(), userId: randomUUID() };

    // Action
    await cursor.save(position);

    // Assert
    expect(await cursor.load()).toEqual(position);
  });

  test("should clear the position when saved without one", async () => {
    // Setup
    const { cursor, keyStore } = setup();
    await cursor.save({ channelId: randomUUID(), userId: randomUUID() });

    // Action
    await cursor.save(undefined);

    // Assert
    expect(await cursor.load()).toBeUndefined();
    expect(await keyStore.getItemPrimary(KEY)).toBeNull();
  });

  test("should start over when the stored value is not a position", async () => {
    // Setup
    const { cursor, keyStore } = setup();
    await keyStore.setItemWithExpiry(KEY, 60, "not json");
    const wrongShape = setup();
    await wrongShape.keyStore.setItemWithExpiry(KEY, 60, JSON.stringify({ channelId: "not-a-uuid", userId: "u" }));

    // Action
    const [malformed, invalid] = [await cursor.load(), await wrongShape.cursor.load()];

    // Assert
    expect(malformed).toBeUndefined();
    expect(invalid).toBeUndefined();
  });

  test("should forget the position once it expires", async () => {
    // Setup
    const { cursor, advance } = setup();
    await cursor.save({ channelId: randomUUID(), userId: randomUUID() });

    // Action
    advance(7 * 24 * 60 * 60 * 1000);

    // Assert
    expect(await cursor.load()).toBeUndefined();
  });
});
