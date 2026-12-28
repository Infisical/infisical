import { describe, expect, test, vi } from "vitest";

import { InMemoryKeyStore } from "@app/domains/lib/key-store/testing/in-memory-key-store";

import { FolderAccessRosterCache } from "./folder-access-roster-cache";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}));

describe("FolderAccessRosterCache.invalidate", () => {
  test("should bump the project's roster version under the key the folder access listing reads", async () => {
    // Setup
    const keyStore = new InMemoryKeyStore();
    const cache = new FolderAccessRosterCache(keyStore);

    // Action
    await cache.invalidate("project-1");
    const first = Number(await keyStore.getItem("project-folder-access-roster-version:project-1"));
    await cache.invalidate("project-1");
    const second = Number(await keyStore.getItem("project-folder-access-roster-version:project-1"));

    // Assert
    expect(first).toBeGreaterThan(0);
    expect(second).toBe(first + 1);
    expect(await keyStore.getItem("project-folder-access-roster-version:project-2")).toBeNull();
  });

  test("should not throw when the key store fails", async () => {
    // Setup
    const cache = new FolderAccessRosterCache({
      incrementSeededWithExpiry: async () => {
        throw new Error("redis down");
      }
    });

    // Action
    const result = cache.invalidate("project-1");

    // Assert
    await expect(result).resolves.toBeUndefined();
  });
});
