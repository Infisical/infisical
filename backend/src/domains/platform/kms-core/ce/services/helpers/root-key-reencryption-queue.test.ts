import type { TDomainQueue } from "@app/domains/lib/jobs";

import { RootKeyReencryptionQueue, RootKeyReencryptionQueues } from "./root-key-reencryption-queue";

describe("RootKeyReencryptionQueue.enqueue", () => {
  test("should queue the run under an id made from its versions, so a run is never queued twice", async () => {
    // Setup
    const queue = vi.fn().mockResolvedValue(undefined);
    const queueService = { queue } as unknown as Pick<TDomainQueue, "queue">;

    // Action
    await new RootKeyReencryptionQueue(queueService).enqueue({ fromVersion: 1, toVersion: 2 });

    // Assert
    expect(queue).toHaveBeenCalledWith(
      RootKeyReencryptionQueues.queue,
      RootKeyReencryptionQueues.job,
      { fromVersion: 1, toVersion: 2 },
      expect.objectContaining({
        jobId: "kms-root-key-reencryption-1-2",
        attempts: 3,
        removeOnComplete: true,
        removeOnFail: true
      })
    );
  });
});
