import type { TActorContext } from "@app/domains/lib/actor-context";
import { ReadFrom } from "@app/domains/lib/data-access";
import { InMemoryKeyStore } from "@app/domains/lib/key-store/testing/in-memory-key-store";
import { SmtpTemplates } from "@app/domains/lib/mail";
import { FakeMailer } from "@app/domains/lib/mail/testing/fake-mailer";
import { NotificationType } from "@app/domains/platform/in-app-notifications/ce/module";
import { FakeInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/testing/fake-instance-config-service";

import { AuditLogVolumeAlertCache } from "../../data-access/audit-log-volume-alert-cache";
import { buildInMemoryAuditLogTransactions } from "../../testing/in-memory-audit-log-store";
import type { TAuditLogStorageBackend } from "../dependencies";
import { AuditLogStorageService, type TAuditLogStorageConfig } from "./service";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}));

const ALERT_KEY = "audit-log-migration-alert-last-row-count";
const OVER_THRESHOLD = 350_000_000;

const admin = (id: string, email: string | null) => ({ id, email });

const createHarness = ({
  readBackend = "postgres",
  config = {},
  disablePostgresStorage = false,
  rowCount = OVER_THRESHOLD,
  admins = [admin("u1", "a@example.com"), admin("u2", "a@example.com"), admin("u3", null)]
}: {
  readBackend?: TAuditLogStorageBackend;
  config?: Partial<TAuditLogStorageConfig>;
  disablePostgresStorage?: boolean;
  rowCount?: number;
  admins?: { id: string; email: string | null }[];
} = {}) => {
  const { auditLogStore, transactionRunner } = buildInMemoryAuditLogTransactions();
  const getApproximateRowCount = vi.spyOn(auditLogStore, "getApproximateRowCount").mockResolvedValue(rowCount);
  const keyStore = new InMemoryKeyStore();
  const orgAssert = vi.fn();
  const serverAdminService = { listUsers: vi.fn(async () => ({ users: admins, total: admins.length })) };
  const mailer = new FakeMailer();
  const inAppNotificationService = { createUserNotifications: vi.fn(async () => undefined) };
  const service = new AuditLogStorageService(
    { backend: readBackend },
    auditLogStore,
    transactionRunner,
    new AuditLogVolumeAlertCache(keyStore),
    { getOrgPermission: vi.fn(async () => ({ assert: orgAssert })) } as never,
    new FakeInstanceConfigService({ env: { DISABLE_POSTGRES_AUDIT_LOG_STORAGE: disablePostgresStorage } }),
    serverAdminService as never,
    mailer,
    inAppNotificationService as never,
    {
      isCloud: false,
      isAuditLogGenerationDisabled: false,
      siteUrl: "https://infisical.example.com",
      ...config
    }
  );
  return {
    service,
    auditLogStore,
    getApproximateRowCount,
    keyStore,
    orgAssert,
    serverAdminService,
    mailer,
    inAppNotificationService
  };
};

describe("AuditLogStorageService.getPostgresStorageStatus", () => {
  test("should report the storage flags and the row count from the primary", async () => {
    // Setup
    const { service, getApproximateRowCount, orgAssert } = createHarness({
      readBackend: "clickhouse",
      disablePostgresStorage: true,
      rowCount: 42
    });

    // Action
    const status = await service.getPostgresStorageStatus({} as TActorContext);

    // Assert
    expect(orgAssert).toHaveBeenCalledOnce();
    expect(getApproximateRowCount).toHaveBeenCalledWith({ readFrom: ReadFrom.Primary });
    expect(status).toEqual({
      clickHouseConfigured: true,
      auditLogGenerationDisabled: false,
      auditLogStorageDisabled: true,
      auditLogRowCount: 42
    });
  });

  test("should report 0 rows when the count fails", async () => {
    // Setup
    const { service, getApproximateRowCount } = createHarness();
    getApproximateRowCount.mockRejectedValueOnce(new Error("db down"));

    // Action
    const status = await service.getPostgresStorageStatus({} as TActorContext);

    // Assert
    expect(status.auditLogRowCount).toBe(0);
  });
});

describe("AuditLogStorageService.pruneExpiredLogs", () => {
  test("should delete expired logs batch by batch until none is left", async () => {
    // Setup
    const { service, auditLogStore } = createHarness();
    const deleteExpired = vi
      .spyOn(auditLogStore, "deleteExpired")
      .mockResolvedValueOnce(10_000)
      .mockResolvedValueOnce(3)
      .mockResolvedValueOnce(0);

    // Action
    await service.pruneExpiredLogs();

    // Assert
    expect(deleteExpired).toHaveBeenCalledTimes(3);
    expect(deleteExpired).toHaveBeenCalledWith(expect.any(Date), 10_000);
    const cutoffs = new Set(deleteExpired.mock.calls.map(([cutoff]) => cutoff));
    expect(cutoffs.size).toBe(1);
  });

  test("should give up after three failures in a row without throwing", async () => {
    // Setup
    const { service, auditLogStore } = createHarness();
    const deleteExpired = vi.spyOn(auditLogStore, "deleteExpired").mockRejectedValue(new Error("timeout"));

    // Action
    await service.pruneExpiredLogs();

    // Assert
    expect(deleteExpired).toHaveBeenCalledTimes(3);
  });

  test("should keep going after a failure that a retry gets past", async () => {
    // Setup
    const { service, auditLogStore } = createHarness();
    const deleteExpired = vi
      .spyOn(auditLogStore, "deleteExpired")
      .mockRejectedValueOnce(new Error("timeout"))
      .mockResolvedValueOnce(5)
      .mockResolvedValueOnce(0);

    // Action
    await service.pruneExpiredLogs();

    // Assert
    expect(deleteExpired).toHaveBeenCalledTimes(3);
  });
});

describe("AuditLogStorageService.checkVolumeMigrationAlert", () => {
  test.each([
    ["ClickHouse stores the logs", { readBackend: "clickhouse" as const }],
    ["the instance is Infisical Cloud", { config: { isCloud: true } }],
    ["audit log generation is off", { config: { isAuditLogGenerationDisabled: true } }],
    ["Postgres storage is off", { disablePostgresStorage: true }],
    ["Postgres holds fewer rows than the threshold", { rowCount: OVER_THRESHOLD - 1 }]
  ])("should not alert when %s", async (_, options) => {
    // Setup
    const { service, mailer, inAppNotificationService } = createHarness(options);

    // Action
    await service.checkVolumeMigrationAlert();

    // Assert
    expect(mailer.sent).toEqual([]);
    expect(inAppNotificationService.createUserNotifications).not.toHaveBeenCalled();
  });

  test("should mail each admin address once, notify every admin and remember the row count for a week", async () => {
    // Setup
    const { service, mailer, inAppNotificationService, serverAdminService, keyStore } = createHarness();
    const setItemWithExpiry = vi.spyOn(keyStore, "setItemWithExpiry");

    // Action
    await service.checkVolumeMigrationAlert();

    // Assert
    expect(serverAdminService.listUsers).toHaveBeenCalledWith({
      limit: 1000,
      offset: 0,
      searchTerm: "",
      adminsOnly: true
    });
    expect(mailer.sent).toEqual([
      {
        template: SmtpTemplates.AuditLogMigrationAlert,
        subjectLine: "Action recommended: Optimize your audit log storage",
        recipients: ["a@example.com"],
        substitutions: { siteUrl: "https://infisical.example.com" }
      }
    ]);
    expect(inAppNotificationService.createUserNotifications).toHaveBeenCalledWith(
      ["u1", "u2", "u3"].map((userId) => ({
        userId,
        type: NotificationType.AUDIT_LOG_MIGRATION_RECOMMENDED,
        title: "Optimize your audit log storage",
        body: "Your audit log volume is growing. To keep searches fast and reduce database load, we recommend streaming logs to an external destination like Splunk or using the built-in ClickHouse integration."
      }))
    );
    expect(setItemWithExpiry).toHaveBeenCalledWith(ALERT_KEY, 604_800, String(OVER_THRESHOLD));
  });

  test("should not alert again until the table grows by the increment", async () => {
    // Setup
    const { service, keyStore, mailer } = createHarness({ rowCount: OVER_THRESHOLD + 9_999_999 });
    await keyStore.setItemWithExpiry(ALERT_KEY, 604_800, String(OVER_THRESHOLD));

    // Action
    await service.checkVolumeMigrationAlert();

    // Assert
    expect(mailer.sent).toEqual([]);
  });

  test("should alert again once the table grew by the increment", async () => {
    // Setup
    const { service, keyStore, mailer } = createHarness({ rowCount: OVER_THRESHOLD + 10_000_000 });
    await keyStore.setItemWithExpiry(ALERT_KEY, 604_800, String(OVER_THRESHOLD));

    // Action
    await service.checkVolumeMigrationAlert();

    // Assert
    expect(mailer.sent).toHaveLength(1);
    expect(await keyStore.getItem(ALERT_KEY)).toBe(String(OVER_THRESHOLD + 10_000_000));
  });

  test("should remember the row count without alerting when there is no admin", async () => {
    // Setup
    const { service, keyStore, mailer, inAppNotificationService } = createHarness({ admins: [] });

    // Action
    await service.checkVolumeMigrationAlert();

    // Assert
    expect(mailer.sent).toEqual([]);
    expect(inAppNotificationService.createUserNotifications).not.toHaveBeenCalled();
    expect(await keyStore.getItem(ALERT_KEY)).toBe(String(OVER_THRESHOLD));
  });

  test("should still notify and remember the count when the mail fails", async () => {
    // Setup
    const { service, keyStore, mailer, inAppNotificationService } = createHarness();
    mailer.failWith = new Error("smtp down");

    // Action
    await service.checkVolumeMigrationAlert();

    // Assert
    expect(inAppNotificationService.createUserNotifications).toHaveBeenCalledOnce();
    expect(await keyStore.getItem(ALERT_KEY)).toBe(String(OVER_THRESHOLD));
  });
});
