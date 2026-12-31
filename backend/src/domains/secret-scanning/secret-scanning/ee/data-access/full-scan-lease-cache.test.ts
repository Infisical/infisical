import { InMemoryKeyStore } from "@app/domains/lib/key-store/testing/in-memory-key-store";

import { describeFullScanLeaseCacheContract, inMemoryLeaseKeyStore } from "../testing/full-scan-lease-cache-contract";
import { FullScanLeaseCache } from "./full-scan-lease-cache";

vi.mock("@app/lib/config/env", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@app/lib/config/env")>()),
  getConfig: vi.fn(() => ({})),
  getSecretScanningScanBudgetMs: vi.fn(() => 90_500)
}));

describeFullScanLeaseCacheContract("in memory", inMemoryLeaseKeyStore);

describe("FullScanLeaseCache expiry", () => {
  test("should hold the lease for as long as a scan may take, counted from the last acquire", async () => {
    // Setup
    let now = 0;
    const cache = new FullScanLeaseCache(new InMemoryKeyStore(() => now));
    await cache.acquire({ resourceId: "repo", scanId: "scan" });
    now = 60_000;
    await cache.acquire({ resourceId: "repo", scanId: "scan" });

    // Action
    now = 60_000 + 90_999;
    const beforeExpiry = await cache.acquire({ resourceId: "repo", scanId: "other" });
    now = 60_000 + 91_000;
    const afterExpiry = await cache.acquire({ resourceId: "repo", scanId: "other" });

    // Assert
    expect([beforeExpiry, afterExpiry]).toEqual([false, true]);
  });
});
