import { ScannerClient } from "./clients/scanner/client";
import { ScanStore } from "./data-access/scan-store";
import { SecretScanningEeModule, type TSecretScanningDeps, type TSecretScanningEnvConfig } from "./module";
import type { TSecretScanningLegacyPorts } from "./services/dependencies";
import { ProviderEventsService } from "./services/provider-events/service";
import { ScanExecutionService } from "./services/scan-execution/service";
import { StuckScansService } from "./services/stuck-scans/service";

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

type TJob = { id?: string; name: string; data: unknown; attemptsMade: number; opts: { attempts?: number } };
type TStartedQueue = { handler: (job: TJob) => Promise<void>; options?: object };

const legacyPorts = {} as TSecretScanningLegacyPorts;

const buildModule = ({ envConfig = {} }: { envConfig?: Partial<TSecretScanningEnvConfig> } = {}) => {
  const started: string[] = [];
  const queues = new Map<string, TStartedQueue>();
  const crons = new Map<string, { pattern: string; handler: () => Promise<void> }>();
  const secretScanning = new SecretScanningEeModule({
    db: {},
    keyStore: {},
    envConfig,
    queueService: {
      start: (name: string, handler: TStartedQueue["handler"], options?: object) => {
        started.push(name);
        queues.set(name, { handler, options });
      }
    },
    cronJob: {
      register: ({ name, ...cron }: { name: string; pattern: string; handler: () => Promise<void> }) => {
        started.push(name);
        crons.set(name, cron);
      }
    }
  } as unknown as TSecretScanningDeps);

  return { secretScanning, started, queues, crons };
};

const startModule = (options?: Parameters<typeof buildModule>[0]) => {
  const module = buildModule(options);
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
    const { started, queues, crons } = startModule();

    // Assert
    expect(started).toEqual([
      "secret-scanning-stuck-scan-reaper",
      "secret-scanning-v2-full-scan",
      "secret-scanning-v2-realtime-scan",
      "secret-scanning-v2"
    ]);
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

describe("SecretScanningEeModule settings", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  test("should give up on scans older than SECRET_SCANNING_STUCK_SCAN_TIMEOUT", async () => {
    // Setup
    vi.useFakeTimers({ now: new Date("2026-01-01T02:00:00.000Z") });
    vi.spyOn(ScanStore.prototype, "listFullScansQueuedBefore").mockResolvedValue([]);
    const listStuck = vi.spyOn(ScanStore.prototype, "listStuck").mockResolvedValue([]);
    const { crons } = startModule({ envConfig: { SECRET_SCANNING_STUCK_SCAN_TIMEOUT: 60 * 60 * 1000 } });

    // Action
    await crons.get("secret-scanning-stuck-scan-reaper")!.handler();

    // Assert
    expect(listStuck).toHaveBeenCalledWith({ before: new Date("2026-01-01T01:00:00.000Z"), limit: 100 });
  });

  test("should refuse a secret value under a path of PARAMS_FOLDER_SECRET_DETECTION_PATHS", async () => {
    // Setup
    vi.spyOn(ScannerClient.prototype, "createTempFolder").mockResolvedValue("/tmp/policy");
    vi.spyOn(ScannerClient.prototype, "deleteTempFolder").mockResolvedValue();
    const writeConfig = vi
      .spyOn(ScannerClient.prototype, "writeConfig")
      .mockImplementation(async ({ content }) => ({ path: "/tmp/policy/config.toml", content }));
    vi.spyOn(ScannerClient.prototype, "containsSecret").mockResolvedValue(true);
    const { secretScanning } = buildModule({
      envConfig: {
        PARAMS_FOLDER_SECRET_DETECTION_ENABLED: true,
        PARAMS_FOLDER_SECRET_DETECTION_PATHS: [{ projectId: "project-1", secretPath: "/params" }],
        PARAMS_FOLDER_SECRET_DETECTION_ENTROPY: 4.2
      }
    });
    const assertAllowed = (secretPath: string) =>
      secretScanning.secretValuePolicyService.assertSecretValuesAllowed({
        projectId: "project-1",
        secretPath,
        secrets: [{ secretKey: "TOKEN", secretValue: "leak" }],
        ignoreValues: []
      });

    // Assert
    await expect(assertAllowed("/params")).rejects.toThrow("Secret value detected in TOKEN");
    expect(writeConfig.mock.calls[0][0].content).toContain("entropy = 4.2");
    await expect(assertAllowed("/other")).resolves.toBeUndefined();
  });
});
