import { describe, expect, test, vi } from "vitest";

import { ActorType } from "@app/lib/auth/actor-types";

import { projectEnvQueueFactory } from "./project-env-queue";

vi.mock("@app/lib/config/env", () => ({
  getConfig: () => ({ isDailyResourceCleanUpDevelopmentMode: false, isSecondaryInstance: false })
}));

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}));

vi.mock("@app/lib/telemetry/metrics", () => ({
  resolveCoreMeter: () => ({ createObservableGauge: () => ({ addCallback: vi.fn() }) })
}));

const ENV_ID = "env-expired";
const PROJECT_ID = "project-1";
const ORG_ID = "org-1";
const TX = { name: "delete-transaction" };

const createWorker = ({ restoredMidFlight = false }: { restoredMidFlight?: boolean } = {}) => {
  const projectEnvDAL = {
    findByIdWithOrgIncludingExpired: vi.fn(async () => ({
      id: ENV_ID,
      orgId: ORG_ID,
      deleteAfter: new Date(Date.now() - 1000)
    })),
    findExpiredForHardDelete: vi.fn(),
    hardDeleteIfExpired: vi.fn(async () =>
      restoredMidFlight ? undefined : { id: ENV_ID, name: "Staging", slug: "staging", position: 2 }
    ),
    transaction: vi.fn(<T>(cb: (tx: unknown) => Promise<T>) => cb(TX)),
    closePositionGap: vi.fn(),
    hardDeleteEnvironmentSecretVersionsInBatches: vi.fn(),
    hardDeleteEnvironmentSecretReferencesInBatches: vi.fn(),
    hardDeleteEnvironmentApprovalSecretLinksInBatches: vi.fn(),
    hardDeleteEnvironmentSecretsInBatches: vi.fn()
  };
  const secretImportVersionDAL = {
    findImportsPinningEnvironmentVersions: vi.fn(async () => [{ id: "import-chained", folderId: "folder-staging" }])
  };
  const secretImportVersionService = { releasePinsOfDeletedEnvironment: vi.fn() };
  const auditLogService = { createAuditLog: vi.fn() };
  let handler: (job: { data: { envId: string; projectId: string } }) => Promise<void> = async () => {};
  const queueService = {
    queue: vi.fn(),
    start: vi.fn((_name: string, jobHandler: typeof handler) => {
      handler = jobHandler;
    })
  };

  const worker = projectEnvQueueFactory({
    projectEnvDAL,
    secretImportVersionDAL,
    secretImportVersionService,
    keyStore: { acquireLock: vi.fn(async () => ({ release: vi.fn() })) },
    auditLogService,
    queueService,
    cronJob: { register: vi.fn() }
  } as never);
  worker.init();

  const run = () => handler({ data: { envId: ENV_ID, projectId: PROJECT_ID } });
  return { run, projectEnvDAL, secretImportVersionDAL, secretImportVersionService, auditLogService };
};

describe("hard-deleting an expired environment", () => {
  test("releases its pins in the delete transaction, syncing imports whose chained pins the batches removed", async () => {
    // Setup
    const { run, projectEnvDAL, secretImportVersionDAL, secretImportVersionService } = createWorker();

    // Action
    await run();

    // Assert
    expect(secretImportVersionDAL.findImportsPinningEnvironmentVersions.mock.invocationCallOrder[0]).toBeLessThan(
      projectEnvDAL.hardDeleteEnvironmentSecretVersionsInBatches.mock.invocationCallOrder[0]
    );
    expect(secretImportVersionService.releasePinsOfDeletedEnvironment).toHaveBeenCalledExactlyOnceWith(
      {
        projectId: PROJECT_ID,
        orgId: ORG_ID,
        envId: ENV_ID,
        actor: ActorType.PLATFORM,
        actorId: "",
        closedByUserId: null,
        pinnedImportIdsToSync: ["import-chained"]
      },
      TX
    );
    expect(secretImportVersionService.releasePinsOfDeletedEnvironment.mock.invocationCallOrder[0]).toBeLessThan(
      projectEnvDAL.hardDeleteIfExpired.mock.invocationCallOrder[0]
    );
  });

  test("rolls the release back and skips the audit log when the environment was restored mid-flight", async () => {
    // Setup
    const { run, projectEnvDAL, auditLogService } = createWorker({ restoredMidFlight: true });

    // Action
    const result = run();

    // Assert
    await expect(result).resolves.toBeUndefined();
    await expect(projectEnvDAL.transaction.mock.results.at(-1)?.value).rejects.toThrow();
    expect(projectEnvDAL.closePositionGap).not.toHaveBeenCalled();
    expect(auditLogService.createAuditLog).not.toHaveBeenCalled();
  });
});
