import type { TActorContext } from "@app/domains/lib/actor-context";
import { ReadFrom } from "@app/domains/lib/data-access";
import { SmtpTemplates, type TDomainMailer } from "@app/domains/lib/mail";
import type { TTransactionRunner } from "@app/domains/lib/transactions";
import { NotificationType, type TInAppNotificationService } from "@app/domains/platform/in-app-notifications/ce/module";
import type { TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";
import {
  OrgPermissionAuditLogsActions,
  type TOrgPermissionService
} from "@app/domains/platform/organizations/ce/module";
import type { TServerAdminService } from "@app/domains/platform/user-accounts/ce/module";
import { CronJobName } from "@app/lib/cron/cron-job";
import { logger } from "@app/lib/logger";

import { AuditLogVolume } from "../../models/audit-log-volume";
import type { TAuditLogReader, TAuditLogStore, TAuditLogStores, TAuditLogVolumeAlertCache } from "../dependencies";
import { assertOrgAuditLogPermission } from "../helpers/audit-log-access";

export type TAuditLogStorageConfig = {
  isCloud: boolean;
  // DISABLE_AUDIT_LOG_GENERATION.
  isAuditLogGenerationDisabled: boolean;
  siteUrl: string | undefined;
};

export type TAuditLogPostgresStorageStatus = {
  clickHouseConfigured: boolean;
  auditLogGenerationDisabled: boolean;
  auditLogStorageDisabled: boolean;
  auditLogRowCount: number;
};

export type TAuditLogStorageService = {
  getPostgresStorageStatus(actor: TActorContext): Promise<TAuditLogPostgresStorageStatus>;
  // Deletes every expired audit log from Postgres, a batch at a time. Never throws.
  pruneExpiredLogs(): Promise<void>;
  // Tells the instance admins once Postgres holds enough audit logs that they should move them elsewhere, and again
  // each time it grows by AuditLogVolume.ALERT_ROW_INCREMENT within a week.
  checkVolumeMigrationAlert(): Promise<void>;
};

// The name and schedules are frozen: the previous release registers the same cron.
export const AuditLogStorageCrons = {
  dailyCleanup: {
    name: CronJobName.DailyAuditLogCleanup,
    production: { pattern: "30 3 * * *", timeoutMs: 45 * 60_000 },
    development: { pattern: "*/5 * * * *", timeoutMs: 5 * 60_000 },
    runHashTtlS: 3 * 24 * 60 * 60
  }
};

const PRUNE_BATCH_SIZE = 10_000;
const PRUNE_MAX_CONSECUTIVE_FAILURES = 3;
const PRUNE_PAUSE_MS = 10;

const MAX_ADMINS_ALERTED = 1000;

const pause = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });

export class AuditLogStorageService implements TAuditLogStorageService {
  constructor(
    // The backend audit logs are read from, chosen once for every service of the module.
    private readonly auditLogReader: Pick<TAuditLogReader, "backend">,
    private readonly auditLogStore: TAuditLogStore,
    private readonly transactionRunner: TTransactionRunner<TAuditLogStores>,
    private readonly auditLogVolumeAlertCache: TAuditLogVolumeAlertCache,
    private readonly orgPermissionService: TOrgPermissionService,
    private readonly instanceConfigService: TInstanceConfigService,
    private readonly serverAdminService: TServerAdminService,
    private readonly mailer: TDomainMailer,
    private readonly inAppNotificationService: TInAppNotificationService,
    private readonly config: TAuditLogStorageConfig
  ) {}

  async getPostgresStorageStatus(actor: TActorContext): Promise<TAuditLogPostgresStorageStatus> {
    await assertOrgAuditLogPermission(this.orgPermissionService, actor, OrgPermissionAuditLogsActions.Read);

    const { DISABLE_POSTGRES_AUDIT_LOG_STORAGE } = await this.instanceConfigService.getOverridableEnv();
    return {
      clickHouseConfigured: this.storesInClickHouse,
      auditLogGenerationDisabled: this.config.isAuditLogGenerationDisabled,
      auditLogStorageDisabled: Boolean(DISABLE_POSTGRES_AUDIT_LOG_STORAGE),
      auditLogRowCount: await this.approximateRowCount()
    };
  }

  // One short transaction per batch, so a big backlog never holds a connection or lock for long. Gives up after a
  // few failures in a row; the next run picks up the rest.
  async pruneExpiredLogs(): Promise<void> {
    const now = new Date();
    let deleted = 0;
    let consecutiveFailures = 0;

    logger.info("daily-resource-cleanup: audit log started");
    do {
      try {
        // eslint-disable-next-line no-await-in-loop -- batches run one after another on purpose
        deleted = await this.transactionRunner.run(({ stores }) =>
          stores.auditLogStore.deleteExpired(now, PRUNE_BATCH_SIZE)
        );
        consecutiveFailures = 0;
      } catch (error) {
        consecutiveFailures += 1;
        deleted = 0;
        logger.error(error, "Failed to delete audit log on pruning");
      }
      // eslint-disable-next-line no-await-in-loop
      await pause(PRUNE_PAUSE_MS);
    } while (deleted > 0 || (consecutiveFailures > 0 && consecutiveFailures < PRUNE_MAX_CONSECUTIVE_FAILURES));
    logger.info("daily-resource-cleanup: audit log completed");
  }

  async checkVolumeMigrationAlert(): Promise<void> {
    const { DISABLE_POSTGRES_AUDIT_LOG_STORAGE } = await this.instanceConfigService.getOverridableEnv();
    if (
      this.storesInClickHouse ||
      this.config.isCloud ||
      this.config.isAuditLogGenerationDisabled ||
      DISABLE_POSTGRES_AUDIT_LOG_STORAGE
    ) {
      return;
    }

    const volume = AuditLogVolume.restore({ rowCount: await this.approximateRowCount() });
    if (!volume.isOverWarningThreshold) return;

    const lastAlertedRowCount = await this.auditLogVolumeAlertCache.findLastAlertedRowCount();
    if (!volume.warrantsAlertSince(lastAlertedRowCount)) return;

    logger.info(
      `checkPostgresAuditLogVolumeMigrationAlert: alert triggered (rowCount=${volume.rowCount}, lastAlerted=${lastAlertedRowCount})`
    );

    const { users: admins } = await this.serverAdminService.listUsers({
      limit: MAX_ADMINS_ALERTED,
      offset: 0,
      searchTerm: "",
      adminsOnly: true
    });
    if (!admins.length) {
      await this.auditLogVolumeAlertCache.saveLastAlertedRowCount(volume.rowCount);
      return;
    }

    const recipients = [...new Set(admins.flatMap((admin) => (admin.email ? [admin.email] : [])))];
    if (recipients.length) {
      try {
        await this.mailer.sendMail({
          template: SmtpTemplates.AuditLogMigrationAlert,
          subjectLine: "Action recommended: Optimize your audit log storage",
          recipients,
          substitutions: { siteUrl: this.config.siteUrl }
        });
      } catch (error) {
        logger.error(error, "Failed to send audit log migration alert email");
      }
    }

    await this.inAppNotificationService
      .createUserNotifications(
        admins.map((admin) => ({
          userId: admin.id,
          type: NotificationType.AUDIT_LOG_MIGRATION_RECOMMENDED,
          title: "Optimize your audit log storage",
          body: "Your audit log volume is growing. To keep searches fast and reduce database load, we recommend streaming logs to an external destination like Splunk or using the built-in ClickHouse integration."
        }))
      )
      .catch((error) => {
        logger.error(error, "Failed to create audit log migration alert notifications");
      });

    await this.auditLogVolumeAlertCache.saveLastAlertedRowCount(volume.rowCount);
    logger.info(`checkPostgresAuditLogVolumeMigrationAlert: alert sent to super admins (rowCount=${volume.rowCount})`);
  }

  private get storesInClickHouse(): boolean {
    return this.auditLogReader.backend === "clickhouse";
  }

  // From the primary. A failure reads as 0, so neither the status page nor the daily alert fails over a statistic.
  private async approximateRowCount(): Promise<number> {
    try {
      return await this.auditLogStore.getApproximateRowCount({ readFrom: ReadFrom.Primary });
    } catch (error) {
      logger.error(error, "Failed to get approximate audit log row count");
      return 0;
    }
  }
}
