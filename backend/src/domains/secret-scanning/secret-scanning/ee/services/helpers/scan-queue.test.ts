import type { TDomainQueue } from "@app/domains/lib/jobs";
import { QueueJobs, QueueName } from "@app/queue/queue-service";

import { SecretScanningDataSource } from "../../models/secret-scanning-enums";
import { ScanQueue, SecretScanningJobs, SecretScanningQueues } from "./scan-queue";

const createQueue = () => {
  const queue = vi.fn(async () => undefined);
  return { queue, scanQueue: new ScanQueue({ queue } as unknown as TDomainQueue) };
};

describe("Secret Scanning queue names", () => {
  test("should match the ones other pods use", () => {
    expect(SecretScanningQueues).toEqual({
      general: QueueName.SecretScanningV2,
      fullScan: QueueName.SecretScanningV2FullScan,
      realtimeScan: QueueName.SecretScanningV2RealtimeScan
    });
    expect(SecretScanningJobs).toEqual({
      fullScan: QueueJobs.SecretScanningV2FullScan,
      realtimeScan: QueueJobs.SecretScanningV2DiffScan,
      notification: QueueJobs.SecretScanningV2SendNotification,
      providerEvent: QueueJobs.SecretScanningV2DataSourceEvent
    });
  });
});

describe("ScanQueue.enqueueFullScan", () => {
  test("should key the job by its scan and retry it", async () => {
    // Setup
    const { queue, scanQueue } = createQueue();
    const job = { scanId: "scan-1", resourceId: "resource-1", dataSourceId: "ds-1" };

    // Action
    await scanQueue.enqueueFullScan(job);

    // Assert
    expect(queue).toHaveBeenCalledWith("secret-scanning-v2-full-scan", "secret-scanning-v2-full-scan", job, {
      jobId: "scan-1",
      removeOnFail: true,
      attempts: 3,
      backoff: { type: "fixed", delay: 60_000 }
    });
  });
});

describe("ScanQueue.enqueueRealtimeScan", () => {
  test("should run once", async () => {
    // Setup
    const { queue, scanQueue } = createQueue();
    const job = { scanId: "scan-1" } as Parameters<ScanQueue["enqueueRealtimeScan"]>[0];

    // Action
    await scanQueue.enqueueRealtimeScan(job);

    // Assert
    expect(queue).toHaveBeenCalledWith("secret-scanning-v2-realtime-scan", "secret-scanning-v2-diff-scan", job, {
      jobId: "scan-1",
      removeOnFail: true
    });
  });
});

describe("ScanQueue.enqueueProviderEvent", () => {
  test("should key the job by the provider's delivery and retry it", async () => {
    // Setup
    const { queue, scanQueue } = createQueue();
    const job = { dataSourceType: SecretScanningDataSource.GitHub } as Parameters<ScanQueue["enqueueProviderEvent"]>[0];

    // Action
    await scanQueue.enqueueProviderEvent(job, "delivery-1");

    // Assert
    expect(queue).toHaveBeenCalledWith("secret-scanning-v2", "secret-scanning-v2-data-source-event", job, {
      jobId: "secret-scanning-data-source-event-github-delivery-1",
      attempts: 3,
      backoff: { type: "fixed", delay: 30_000 }
    });
  });
});
