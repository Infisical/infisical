import { SecretScanningEeModule, type TSecretScanningDeps } from "./module";
import type { TSecretScanningLegacyPorts } from "./services/dependencies";
import { ProviderEventsService } from "./services/provider-events/service";
import { ScanExecutionService } from "./services/scan-execution/service";
import { StuckScansService } from "./services/stuck-scans/service";

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

type TJob = { id?: string; name: string; data: unknown; attemptsMade: number; opts: { attempts?: number } };
type TStartedQueue = { handler: (job: TJob) => Promise<void>; options?: object };

const legacyPorts = {} as TSecretScanningLegacyPorts;

const buildModule = () => {
  const queues = new Map<string, TStartedQueue>();
  const crons = new Map<string, { pattern: string; handler: () => Promise<void> }>();
  const secretScanning = new SecretScanningEeModule({
    db: {},
    keyStore: {},
    envConfig: {},
    queueService: {
      start: (name: string, handler: TStartedQueue["handler"], options?: object) => {
        queues.set(name, { handler, options });
      }
    },
    cronJob: {
      register: ({ name, ...cron }: { name: string; pattern: string; handler: () => Promise<void> }) => {
        crons.set(name, cron);
      }
    }
  } as unknown as TSecretScanningDeps);

  return { secretScanning, queues, crons };
};

const startModule = () => {
  const module = buildModule();
  module.secretScanning.registerLegacyPorts(legacyPorts);
  module.secretScanning.start();
  return module;
};

const spies = () => ({
  fullScan: vi.spyOn(ScanExecutionService.prototype, "runFullScan").mockResolvedValue(),
  realtimeScan: vi.spyOn(ScanExecutionService.prototype, "runRealtimeScan").mockResolvedValue(),
  notification: vi.spyOn(ScanExecutionService.prototype, "drainNotification").mockResolvedValue(),
  providerEvent: vi.spyOn(ProviderEventsService.prototype, "processQueuedEvent").mockResolvedValue()
});

const JOB = { id: "job-1", data: { scanId: "scan-1" }, attemptsMade: 1, opts: { attempts: 3 } };
const RUN = { jobId: "job-1", data: { scanId: "scan-1" }, attemptsMade: 1, attemptLimit: 3 };

describe("SecretScanningEeModule.start", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  test("should refuse to start before its legacy ports are registered", () => {
    // Setup
    const { secretScanning, queues } = buildModule();

    // Action
    const start = () => secretScanning.start();

    // Assert
    expect(start).toThrow("registerLegacyPorts has not been called");
    expect(queues.size).toBe(0);
  });

  test("should start each queue with its own limits, and the reaper every 10 minutes", () => {
    // Action
    const { queues, crons } = startModule();

    // Assert
    expect([...queues].map(([name, { options }]) => [name, options])).toEqual([
      ["secret-scanning-v2-full-scan", { concurrency: 1, maxStalledCount: 2 }],
      ["secret-scanning-v2-realtime-scan", { concurrency: 2 }],
      ["secret-scanning-v2", undefined]
    ]);
    expect([...crons]).toEqual([
      ["secret-scanning-stuck-scan-reaper", expect.objectContaining({ pattern: "*/10 * * * *", runHashTtlS: 3600 })]
    ]);
  });

  test.each([
    {
      name: "a full scan",
      queue: "secret-scanning-v2-full-scan",
      job: "secret-scanning-v2-full-scan",
      handler: "fullScan",
      input: RUN
    },
    {
      name: "a full scan an older pod left on the general queue",
      queue: "secret-scanning-v2",
      job: "secret-scanning-v2-full-scan",
      handler: "fullScan",
      input: RUN
    },
    {
      name: "a realtime scan",
      queue: "secret-scanning-v2-realtime-scan",
      job: "secret-scanning-v2-diff-scan",
      handler: "realtimeScan",
      input: RUN
    },
    {
      name: "a realtime scan an older pod left on the general queue",
      queue: "secret-scanning-v2",
      job: "secret-scanning-v2-diff-scan",
      handler: "realtimeScan",
      input: RUN
    },
    {
      name: "a notification of the previous release",
      queue: "secret-scanning-v2",
      job: "secret-scanning-v2-notification",
      handler: "notification",
      input: JOB.data
    },
    {
      name: "a provider's event",
      queue: "secret-scanning-v2",
      job: "secret-scanning-v2-data-source-event",
      handler: "providerEvent",
      input: JOB.data
    }
  ] as const)("should run $name with nothing but its own handler", async ({ queue, job, handler, input }) => {
    // Setup
    const { [handler]: expected, ...others } = spies();
    const { queues } = startModule();

    // Action
    await queues.get(queue)!.handler({ ...JOB, name: job });

    // Assert
    expect(expected).toHaveBeenCalledExactlyOnceWith(input);
    Object.values(others).forEach((other) => expect(other).not.toHaveBeenCalled());
  });

  test("should count a job queued without attempts as having one", async () => {
    // Setup
    const { realtimeScan } = spies();
    const { queues } = startModule();

    // Action
    await queues
      .get("secret-scanning-v2-realtime-scan")!
      .handler({ ...JOB, name: "secret-scanning-v2-diff-scan", attemptsMade: 0, opts: {} });

    // Assert
    expect(realtimeScan).toHaveBeenCalledWith({ ...RUN, attemptsMade: 0, attemptLimit: 1 });
  });

  test("should ignore a job it doesn't know, which a newer pod may have queued", async () => {
    // Setup
    const handlers = spies();
    const { queues } = startModule();

    // Action
    await queues.get("secret-scanning-v2")!.handler({ ...JOB, name: "something-new" });

    // Assert
    Object.values(handlers).forEach((handler) => expect(handler).not.toHaveBeenCalled());
  });

  test("should recover stuck scans when the reaper runs", async () => {
    // Setup
    const recover = vi.spyOn(StuckScansService.prototype, "recoverStuckScans").mockResolvedValue();
    const { crons } = startModule();

    // Action
    await crons.get("secret-scanning-stuck-scan-reaper")!.handler();

    // Assert
    expect(recover).toHaveBeenCalledOnce();
  });
});
