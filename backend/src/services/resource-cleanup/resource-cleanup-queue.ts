import type { TScimService } from "@app/domains/domains";
import { TInAppNotificationService } from "@app/domains/platform/in-app-notifications/ce/module";
import { TInvitationReminderService } from "@app/domains/platform/org-management/ce/module";
import { TAgentVaultSessionInlineServiceDALFactory } from "@app/ee/services/agent-vault-session/agent-vault-session-inline-service-dal";
import { TAgentVaultSessionInlineSkillDALFactory } from "@app/ee/services/agent-vault-session/agent-vault-session-inline-skill-dal";
import { TAuditLogDALFactory } from "@app/ee/services/audit-log/audit-log-dal";
import { TAuditLogServiceFactory } from "@app/ee/services/audit-log/audit-log-types";
import { THoneyTokenCleanupQueueFactory } from "@app/ee/services/honey-token/honey-token-cleanup-queue";
import { TPamDeviceVerificationDALFactory } from "@app/ee/services/pam-device-posture/pam-device-verification-dal";
import { TScepTransactionDALFactory } from "@app/ee/services/pki-scep/pki-scep-transaction-dal";
import { TKeyValueStoreDALFactory } from "@app/keystore/key-value-store-dal";
import { getConfig } from "@app/lib/config/env";
import { CronJobName, TCronJobFactory } from "@app/lib/cron/cron-job";
import { logger } from "@app/lib/logger";

import { TApprovalPolicyServiceFactory } from "../approval-policy/approval-policy-service";
import { TApprovalRequestGrantsDALFactory } from "../approval-policy/approval-request-dal";
import { TCertificateRequestDALFactory } from "../certificate-request/certificate-request-dal";
import { TIdentityAccessTokenDALFactory } from "../identity-access-token/identity-access-token-dal";
import { TIdentityAccessTokenRevocationDALFactory } from "../identity-access-token/identity-access-token-revocation-dal";
import { TIdentityUaClientSecretDALFactory } from "../identity-ua/identity-ua-client-secret-dal";
import { TSecretFolderVersionDALFactory } from "../secret-folder/secret-folder-version-dal";
import { TSecretSharingDALFactory } from "../secret-sharing/secret-sharing-dal";
import { TSecretVersionV2DALFactory } from "../secret-v2-bridge/secret-version-dal";
import { TSecretVersionDALFactory } from "../secret/secret-version-dal";
import { TServiceTokenServiceFactory } from "../service-token/service-token-service";

type TDailyResourceCleanUpQueueServiceFactoryDep = {
  auditLogDAL: Pick<TAuditLogDALFactory, "pruneAuditLog">;
  auditLogService: Pick<TAuditLogServiceFactory, "checkPostgresAuditLogVolumeMigrationAlert">;
  identityAccessTokenDAL: Pick<TIdentityAccessTokenDALFactory, "removeExpiredTokens">;
  identityAccessTokenRevocationDAL: Pick<TIdentityAccessTokenRevocationDALFactory, "removeExpiredRevocations">;
  identityUniversalAuthClientSecretDAL: Pick<TIdentityUaClientSecretDALFactory, "removeExpiredClientSecrets">;
  secretVersionDAL: Pick<TSecretVersionDALFactory, "pruneExcessVersions">;
  secretVersionV2DAL: Pick<TSecretVersionV2DALFactory, "pruneExcessVersions" | "pruneOrphanedVersions">;
  secretFolderVersionDAL: Pick<TSecretFolderVersionDALFactory, "pruneExcessVersions">;
  secretSharingDAL: Pick<TSecretSharingDALFactory, "pruneExpiredSharedSecrets" | "pruneExpiredSecretRequests">;
  serviceTokenService: Pick<TServiceTokenServiceFactory, "notifyExpiringTokens">;
  cronJob: TCronJobFactory;
  invitationReminderService: TInvitationReminderService;
  inAppNotificationService: Pick<TInAppNotificationService, "pruneExpiredNotifications">;
  keyValueStoreDAL: Pick<TKeyValueStoreDALFactory, "pruneExpiredKeys">;
  scimService: Pick<TScimService, "notifyExpiringTokens">;
  approvalPolicyService: Pick<TApprovalPolicyServiceFactory, "expireOverdueRequests">;
  approvalRequestGrantsDAL: Pick<TApprovalRequestGrantsDALFactory, "markExpiredGrants">;
  certificateRequestDAL: Pick<TCertificateRequestDALFactory, "markExpiredApprovalRequests">;
  scepTransactionDAL: Pick<TScepTransactionDALFactory, "pruneExpiredTransactions">;
  pamDeviceVerificationDAL: Pick<TPamDeviceVerificationDALFactory, "pruneExpired">;
  honeyTokenCleanupQueue: Pick<THoneyTokenCleanupQueueFactory, "queueFolderlessHoneyTokenCleanup">;
  agentVaultSessionInlineServiceDAL: Pick<TAgentVaultSessionInlineServiceDALFactory, "deleteSecretsOfEndedSessions">;
  agentVaultSessionInlineSkillDAL: Pick<TAgentVaultSessionInlineSkillDALFactory, "deleteFilesOfEndedSessions">;
};

export type TDailyResourceCleanUpQueueServiceFactory = ReturnType<typeof dailyResourceCleanUpQueueServiceFactory>;

export const dailyResourceCleanUpQueueServiceFactory = ({
  auditLogDAL,
  auditLogService,
  cronJob,
  secretVersionDAL,
  secretFolderVersionDAL,
  secretSharingDAL,
  secretVersionV2DAL,
  identityAccessTokenDAL,
  identityAccessTokenRevocationDAL,
  identityUniversalAuthClientSecretDAL,
  serviceTokenService,
  scimService,
  invitationReminderService,
  inAppNotificationService,
  keyValueStoreDAL,
  approvalPolicyService,
  approvalRequestGrantsDAL,
  certificateRequestDAL,
  scepTransactionDAL,
  pamDeviceVerificationDAL,
  honeyTokenCleanupQueue,
  agentVaultSessionInlineServiceDAL,
  agentVaultSessionInlineSkillDAL
}: TDailyResourceCleanUpQueueServiceFactoryDep) => {
  const appCfg = getConfig();

  if (appCfg.isDailyResourceCleanUpDevelopmentMode) {
    logger.warn("Daily Resource Clean Up is in development mode.");
  }

  const init = () => {
    const devMode = appCfg.isDailyResourceCleanUpDevelopmentMode;

    const heavyCleanupTimeoutMs = devMode ? 5 * 60_000 : 45 * 60_000;
    const lightCleanupTimeoutMs = devMode ? 5 * 60_000 : 15 * 60_000;
    const dailyNotificationTimeoutMs = devMode ? 5 * 60_000 : 15 * 60_000;
    const frequentCleanupTimeoutMs = devMode ? 5 * 60_000 : 10 * 60_000;
    const isClickHouseAuditLogEnabled = appCfg.isClickHouseConfigured && appCfg.CLICKHOUSE_AUDIT_LOG_ENABLED;

    cronJob.register({
      name: CronJobName.DailyResourceCleanup,
      pattern: devMode ? "*/5 * * * *" : "30 0 * * *",
      runHashTtlS: 3 * 24 * 60 * 60,
      handlerTimeoutMs: lightCleanupTimeoutMs,
      leaseDurationMs: lightCleanupTimeoutMs,
      enabled: !appCfg.isSecondaryInstance,
      handler: async () => {
        logger.info(`cron[${CronJobName.DailyResourceCleanup}]: task started`);
        await identityUniversalAuthClientSecretDAL.removeExpiredClientSecrets();
        await secretSharingDAL.pruneExpiredSharedSecrets();
        await secretSharingDAL.pruneExpiredSecretRequests();
        await inAppNotificationService.pruneExpiredNotifications();
        await keyValueStoreDAL.pruneExpiredKeys();
        await scepTransactionDAL.pruneExpiredTransactions();
        await pamDeviceVerificationDAL.pruneExpired();
        await identityAccessTokenRevocationDAL.removeExpiredRevocations();
      }
    });

    cronJob.register({
      name: CronJobName.DailySecretVersionCleanup,
      pattern: devMode ? "*/5 * * * *" : "30 1 * * *",
      runHashTtlS: 3 * 24 * 60 * 60,
      handlerTimeoutMs: heavyCleanupTimeoutMs,
      leaseDurationMs: heavyCleanupTimeoutMs,
      enabled: !appCfg.isSecondaryInstance,
      handler: async () => {
        logger.info(`cron[${CronJobName.DailySecretVersionCleanup}]: task started`);
        await secretVersionV2DAL.pruneOrphanedVersions();
        await secretVersionDAL.pruneExcessVersions();
        await secretVersionV2DAL.pruneExcessVersions();
        await secretFolderVersionDAL.pruneExcessVersions();
      }
    });

    cronJob.register({
      name: CronJobName.DailyAuditLogCleanup,
      pattern: devMode ? "*/5 * * * *" : "30 3 * * *",
      runHashTtlS: 3 * 24 * 60 * 60,
      handlerTimeoutMs: heavyCleanupTimeoutMs,
      leaseDurationMs: heavyCleanupTimeoutMs,
      enabled: !appCfg.isSecondaryInstance && !isClickHouseAuditLogEnabled,
      handler: async () => {
        logger.info(`cron[${CronJobName.DailyAuditLogCleanup}]: task started`);
        await auditLogDAL.pruneAuditLog();
      }
    });

    cronJob.register({
      name: CronJobName.DailyResourceNotification,
      pattern: devMode ? "*/5 * * * *" : "0 0 * * *",
      runHashTtlS: 3 * 24 * 60 * 60,
      handlerTimeoutMs: dailyNotificationTimeoutMs,
      leaseDurationMs: dailyNotificationTimeoutMs,
      enabled: !appCfg.isSecondaryInstance,
      handler: async () => {
        logger.info(`cron[${CronJobName.DailyResourceNotification}]: task started`);
        await serviceTokenService.notifyExpiringTokens();
        await scimService.notifyExpiringTokens();
        await invitationReminderService.notifyInvitedUsers();
        await auditLogService.checkPostgresAuditLogVolumeMigrationAlert();
      }
    });

    cronJob.register({
      name: CronJobName.FrequentResourceCleanup,
      pattern: devMode ? "*/5 * * * *" : "0 * * * *",
      runHashTtlS: 1 * 24 * 60 * 60,
      enabled: !appCfg.isSecondaryInstance,
      handlerTimeoutMs: frequentCleanupTimeoutMs,
      leaseDurationMs: frequentCleanupTimeoutMs,
      handler: async () => {
        logger.info(`cron[${CronJobName.FrequentResourceCleanup}]: task started`);
        await identityAccessTokenDAL.removeExpiredTokens();
        const newlyExpired = await approvalPolicyService.expireOverdueRequests();
        if (newlyExpired > 0) {
          await certificateRequestDAL.markExpiredApprovalRequests();
        }
        await approvalRequestGrantsDAL.markExpiredGrants();
        await honeyTokenCleanupQueue.queueFolderlessHoneyTokenCleanup();
        // Revoke deletes them at once, so this catches sessions that expired or lost their owner within the hour.
        await agentVaultSessionInlineServiceDAL.deleteSecretsOfEndedSessions();
        await agentVaultSessionInlineSkillDAL.deleteFilesOfEndedSessions();
      }
    });
  };

  return {
    init
  };
};
