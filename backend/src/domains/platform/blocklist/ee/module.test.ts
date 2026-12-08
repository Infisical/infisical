import { BlocklistEntryType, TBlocklistEntry, TLicenseServerBlocklist } from "@app/domains/platform/license/ce/module";
import type { startLocalRefresh } from "@app/lib/cron/local-refresh";

import { BlockScope } from "./models/blocklist";
import { BlocklistEeModule } from "./module";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() }
}));

const ORG_ID = "6f1c6c2e-8d0a-4a7e-9a55-1d2f3b4c5d6e";

const orgEntry: TBlocklistEntry = {
  id: "c1d2e3f4-a5b6-4c7d-8e9f-0a1b2c3d4e5f",
  type: BlocklistEntryType.OrgId,
  value: ORG_ID,
  message: "Blocked for abuse",
  expiresAt: null
};

type TScheduled = {
  name: string;
  intervalMs: number;
  task: () => Promise<void> | void;
  stop: ReturnType<typeof vi.fn>;
};

const build = async (firstLoad: "ok" | "fail") => {
  const getBlocklist = vi.fn<TLicenseServerBlocklist["getBlocklist"]>();
  if (firstLoad === "fail") getBlocklist.mockRejectedValueOnce(new Error("unavailable"));
  getBlocklist.mockResolvedValue([orgEntry]);
  const scheduled: TScheduled[] = [];
  const fakeStart = ((dto: Parameters<typeof startLocalRefresh>[0]) => {
    const job = { ...dto, stop: vi.fn() };
    scheduled.push(job);
    return { stop: job.stop };
  }) as typeof startLocalRefresh;
  const module = await BlocklistEeModule.create({
    licenseBlocklist: { getBlocklist },
    isCloud: true,
    startLocalRefresh: fakeStart
  });
  return { module, scheduled, getBlocklist };
};

describe("BlocklistEeModule.startBackgroundSync", () => {
  test("should only schedule the 5 minute refresh when the boot load succeeded", async () => {
    // Setup
    const { module, scheduled } = await build("ok");

    // Action
    module.startBackgroundSync();

    // Assert
    expect(scheduled.map((j) => j.name)).toEqual(["cloud-blocklist-sync"]);
  });

  test("should retry every 30 seconds after a failed boot load and stop once a load succeeds", async () => {
    // Setup
    const { module, scheduled } = await build("fail");
    expect(module.blocklistService.findBlock({ orgIds: [ORG_ID] })).toBeNull();

    // Action
    module.startBackgroundSync();
    const retry = scheduled.find((j) => j.name === "cloud-blocklist-initial-load");
    await retry?.task();

    // Assert
    expect(retry?.intervalMs).toBe(30 * 1000);
    expect(retry?.stop).toHaveBeenCalledTimes(1);
    expect(module.blocklistService.findBlock({ orgIds: [ORG_ID] })).toEqual({
      scope: BlockScope.Organization,
      message: "Blocked for abuse"
    });
  });

  test("should keep retrying while the License Server is still down", async () => {
    // Setup
    const { module, scheduled, getBlocklist } = await build("fail");
    getBlocklist.mockRejectedValue(new Error("still unavailable"));

    // Action
    module.startBackgroundSync();
    const retry = scheduled.find((j) => j.name === "cloud-blocklist-initial-load");
    const run = retry?.task();

    // Assert
    await expect(run).rejects.toThrow("still unavailable");
    expect(retry?.stop).not.toHaveBeenCalled();
  });

  test("should stop both jobs when the handle stops", async () => {
    // Setup
    const { module, scheduled } = await build("fail");

    // Action
    module.startBackgroundSync()?.stop();

    // Assert
    expect(scheduled.every((j) => j.stop.mock.calls.length === 1)).toBe(true);
  });
});
