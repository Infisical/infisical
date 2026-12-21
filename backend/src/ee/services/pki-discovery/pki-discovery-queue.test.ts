import { QueueJobs, QueueName } from "@app/queue/queue-service";

import { pkiDiscoveryQueueFactory } from "./pki-discovery-queue";
import { PkiDiscoveryScanStatus } from "./pki-discovery-types";

describe("scheduled discovery pass", () => {
  test("queues every due job except one whose own scan is still pending or running", async () => {
    const dueJobs = [
      { id: "never-scanned", lastScanStatus: null },
      { id: "completed", lastScanStatus: PkiDiscoveryScanStatus.Completed },
      { id: "failed", lastScanStatus: PkiDiscoveryScanStatus.Failed },
      { id: "cancelled", lastScanStatus: PkiDiscoveryScanStatus.Cancelled },
      { id: "pending", lastScanStatus: PkiDiscoveryScanStatus.Pending },
      { id: "running", lastScanStatus: PkiDiscoveryScanStatus.Running }
    ];
    const start = vi.fn<(name: QueueName, handler: (job: { name: QueueJobs }) => Promise<void>) => void>();
    const queue = vi.fn<(name: QueueName, job: QueueJobs, data: { discoveryId: string }) => Promise<void>>();
    pkiDiscoveryQueueFactory({
      pkiDiscoveryConfigDAL: {
        findDueForScan: vi.fn(async () => dueJobs),
        claimScheduledScan: vi.fn(async (id: string) => ({ id }))
      },
      queueService: { start, queue },
      cronJob: { register: vi.fn() }
    } as unknown as Parameters<typeof pkiDiscoveryQueueFactory>[0]).startPkiDiscoveryScanQueue();
    const [, handler] = start.mock.calls.find(([name]) => name === QueueName.PkiDiscoveryScan) ?? [];

    await handler?.({ name: QueueJobs.PkiDiscoveryScheduledScan });

    expect(queue.mock.calls.map(([, , { discoveryId }]) => discoveryId)).toEqual([
      "never-scanned",
      "completed",
      "failed",
      "cancelled"
    ]);
  });
});
