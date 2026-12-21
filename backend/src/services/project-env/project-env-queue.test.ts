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

const createWorker = ({
  restoredMidFlight = false,
  deletedByUserId = null
}: { restoredMidFlight?: boolean; deletedByUserId?: string | null } = {}) => {
  const projectEnvDAL = {
    findByIdWithOrgIncludingExpired: vi.fn(async () => ({
      id: ENV_ID,
      orgId: ORG_ID,
      deleteAfter: new Date(Date.now() - 1000),
      deletedByUserId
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
    secretImportVersionService,
    keyStore: { acquireLock: vi.fn(async () => ({ release: vi.fn() })) },
    auditLogService,
    queueService,
    cronJob: { register: vi.fn() }
  } as never);
  worker.init();

  const run = () => handler({ data: { envId: ENV_ID, projectId: PROJECT_ID } });
  return { run, projectEnvDAL, secretImportVersionService, auditLogService };
};

describe("hard-deleting an expired environment", () => {
  test("releases its pins in the delete transaction, as the user who deleted it so change policies still apply", async () => {
    // Setup
    const { run, projectEnvDAL, secretImportVersionService } = createWorker({ deletedByUserId: "user-1" });

    // Action
    await run();

    // Assert
    expect(secretImportVersionService.releasePinsOfDeletedEnvironment).toHaveBeenCalledExactlyOnceWith(
      {
        projectId: PROJECT_ID,
        orgId: ORG_ID,
        envId: ENV_ID,
        actor: ActorType.USER,
        actorId: "user-1",
        closedByUserId: null
      },
      TX
    );
    expect(projectEnvDAL.hardDeleteEnvironmentSecretVersionsInBatches.mock.invocationCallOrder[0]).toBeLessThan(
      secretImportVersionService.releasePinsOfDeletedEnvironment.mock.invocationCallOrder[0]
    );
    expect(secretImportVersionService.releasePinsOfDeletedEnvironment.mock.invocationCallOrder[0]).toBeLessThan(
      projectEnvDAL.hardDeleteIfExpired.mock.invocationCallOrder[0]
    );
  });

  test("releases its pins as the platform when whoever deleted it is no longer known", async () => {
    // Setup
    const { run, secretImportVersionService } = createWorker();

    // Action
    await run();

    // Assert
    expect(secretImportVersionService.releasePinsOfDeletedEnvironment).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ actor: ActorType.PLATFORM, actorId: "", closedByUserId: null }),
      TX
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
