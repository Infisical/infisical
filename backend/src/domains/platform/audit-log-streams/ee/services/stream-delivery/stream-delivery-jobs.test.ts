import { describe, expect, test, vi } from "vitest";

import type { TDomainCron, TDomainQueue } from "@app/domains/lib/jobs";
import { FakeQueue } from "@app/domains/lib/jobs/testing/fake-queue";

import { LogProvider } from "../../models/audit-log-stream";
import { TStreamDeliveryService } from "./service";
import { registerStreamDeliveryJobs } from "./stream-delivery-jobs";

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

type TRegisteredCron = Parameters<TDomainCron["register"]>[0];

const setup = () => {
  const queue = new FakeQueue();
  const crons: TRegisteredCron[] = [];
  const service = {
    drainStream: vi.fn(async () => undefined),
    sweepStaleClaims: vi.fn(async () => undefined),
    pruneDeliveredRows: vi.fn(async () => undefined)
  } satisfies TStreamDeliveryService;
  registerStreamDeliveryJobs(
    queue as unknown as TDomainQueue,
    { register: (cron) => crons.push(cron) } as TDomainCron,
    service
  );
  return { queue, crons, service };
};

describe("registerStreamDeliveryJobs", () => {
  test("should register the crons under the names and schedules the previous release uses", () => {
    // Setup
    const { crons } = setup();

    // Assert
    expect(crons.map(({ name, pattern }) => ({ name, pattern }))).toEqual([
      { name: "audit-log-stream-outbox-stale-claim-sweeper", pattern: "*/5 * * * *" },
      { name: "audit-log-stream-outbox-cleanup", pattern: "*/15 * * * *" }
    ]);
  });

  test("should drain the stream a flush job names", async () => {
    // Setup
    const { queue, service } = setup();
    const job = { streamId: "stream-1", orgId: "org-a", provider: LogProvider.Splunk };

    // Action
    await queue.handlers.get("audit-log-stream-outbox" as never)?.({ data: job });

    // Assert
    expect(service.drainStream).toHaveBeenCalledWith(job);
  });

  test("should rethrow a crashed flush so the queue records it", async () => {
    // Setup
    const { queue, service } = setup();
    service.drainStream.mockRejectedValueOnce(new Error("database unavailable"));

    // Action
    const run = queue.handlers.get("audit-log-stream-outbox" as never)?.({
      data: { streamId: "stream-1", orgId: "org-a", provider: LogProvider.Splunk }
    });

    // Assert
    await expect(run).rejects.toThrow("database unavailable");
  });

  test("should keep a failed cleanup from failing the cron", async () => {
    // Setup
    const { crons, service } = setup();
    service.pruneDeliveredRows.mockRejectedValueOnce(new Error("statement timeout"));

    // Action
    const run = crons[1].handler();

    // Assert
    await expect(run).resolves.toBeUndefined();
  });
});
