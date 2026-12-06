import { PostHog } from "posthog-node";

import { TCertManagerService } from "@app/domains/certificates/cert-manager/ce/module";
import { TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";
import { TPamAccountDALFactory, TPamRootOrgUsage } from "@app/ee/services/pam-account/pam-account-dal";
import { PamAccountType } from "@app/ee/services/pam/pam-enums";
import { KeyStorePrefixes, KeyStoreTtls, TKeyStoreFactory } from "@app/keystore/keystore";
import { getConfig } from "@app/lib/config/env";
import { CronJobName, TCronJobFactory } from "@app/lib/cron/cron-job";
import { logger } from "@app/lib/logger";

import { TTelemetryDALFactory } from "./telemetry-dal";
import {
  TELEMETRY_SECRET_OPERATIONS_KEY,
  TELEMETRY_SECRET_PROCESSED_KEY,
  TTelemetryServiceFactory
} from "./telemetry-service";
import { PostHogEventTypes } from "./telemetry-types";

const AGGREGATED_EVENTS_HANDLER_TIMEOUT_MS = 8 * 60 * 1000;
const PKI_ORG_USAGE_HANDLER_TIMEOUT_MS = 15 * 60 * 1000;
const PAM_ORG_USAGE_HANDLER_TIMEOUT_MS = 15 * 60 * 1000;

// Every type is written on every run, zero included, so a type an org stops using doesn't keep its last count.
const buildPamOrgUsageProperties = ({
  accounts,
  accountsByType,
  rotatingAccounts,
  accountsWithSessionsLast30Days,
  countedAt
}: Omit<TPamRootOrgUsage, "rootOrgId"> & { countedAt: string }) => ({
  pam_accounts: accounts,
  ...Object.fromEntries(
    Object.values(PamAccountType).map((type) => [
      `pam_accounts_${type.replaceAll("-", "_")}`,
      accountsByType[type] ?? 0
    ])
  ),
  pam_accounts_rotating: rotatingAccounts,
  pam_accounts_with_sessions_30d: accountsWithSessionsLast30Days,
  pam_usage_counted_at: countedAt
});

type TTelemetryQueueServiceFactoryDep = {
  instanceConfigService: TInstanceConfigService;
  cronJob: TCronJobFactory;
  keyStore: Pick<TKeyStoreFactory, "getItem" | "deleteItem" | "setItemWithExpiry">;
  telemetryDAL: TTelemetryDALFactory;
  certManagerService: TCertManagerService;
  pamAccountDAL: Pick<TPamAccountDALFactory, "getUsageByRootOrg">;
  telemetryService: Pick<TTelemetryServiceFactory, "processAggregatedEvents" | "setOrgGroupProperties">;
};

export type TTelemetryQueueServiceFactory = ReturnType<typeof telemetryQueueServiceFactory>;

export const telemetryQueueServiceFactory = ({
  instanceConfigService,
  cronJob,
  keyStore,
  telemetryDAL,
  certManagerService,
  pamAccountDAL,
  telemetryService
}: TTelemetryQueueServiceFactoryDep) => {
  const appCfg = getConfig();
  const postHog =
    appCfg.isProductionMode && appCfg.TELEMETRY_ENABLED
      ? new PostHog(appCfg.POSTHOG_PROJECT_API_KEY, { host: appCfg.POSTHOG_HOST, flushAt: 1, flushInterval: 0 })
      : undefined;

  // every day at midnight a telemetry job executes on self-hosted instances
  const startTelemetryCheck = () => {
    // cloud instances skip telemetry stats
    if (appCfg.INFISICAL_CLOUD || !postHog) return;

    cronJob.register({
      name: CronJobName.TelemetryInstanceStats,
      pattern: "0 0 * * *",
      runHashTtlS: 3 * 24 * 60 * 60,
      handler: async () => {
        const { instanceId } = await instanceConfigService.getSettings();
        const telemetryStats = await telemetryDAL.getTelemetryInstanceStats();
        const numberOfSecretOperationsMade = parseInt(
          (await keyStore.getItem(TELEMETRY_SECRET_OPERATIONS_KEY)) || "0",
          10
        );
        const numberOfSecretProcessed = parseInt((await keyStore.getItem(TELEMETRY_SECRET_PROCESSED_KEY)) || "0", 10);
        const stats = {
          ...telemetryStats,
          numberOfSecretProcessed,
          numberOfSecretOperationsMade,
          ...(appCfg.INFISICAL_PLATFORM_VERSION ? { infisicalVersion: appCfg.INFISICAL_PLATFORM_VERSION } : {})
        };

        postHog.capture({
          event: PostHogEventTypes.TelemetryInstanceStats,
          distinctId: instanceId,
          properties: stats
        });
        await keyStore.deleteItem(TELEMETRY_SECRET_PROCESSED_KEY);
        await keyStore.deleteItem(TELEMETRY_SECRET_OPERATIONS_KEY);
      }
    });
  };

  const startAggregatedEventsJob = () => {
    if (!postHog) return;

    cronJob.register({
      name: CronJobName.TelemetryAggregatedEvents,
      pattern: "*/10 * * * *",
      runHashTtlS: 60 * 60,
      handlerTimeoutMs: AGGREGATED_EVENTS_HANDLER_TIMEOUT_MS,
      leaseDurationMs: AGGREGATED_EVENTS_HANDLER_TIMEOUT_MS,
      handler: async () => {
        await telemetryService.processAggregatedEvents();
      }
    });
  };

  const startPkiOrgUsageJob = () => {
    if (!postHog) return;

    cronJob.register({
      name: CronJobName.TelemetryPkiOrgUsage,
      pattern: "0 2 * * *",
      runHashTtlS: 3 * 24 * 60 * 60,
      handlerTimeoutMs: PKI_ORG_USAGE_HANDLER_TIMEOUT_MS,
      leaseDurationMs: PKI_ORG_USAGE_HANDLER_TIMEOUT_MS,
      handler: async () => {
        const usage = await certManagerService.getPkiUsageByRootOrg();
        const countedAt = new Date().toISOString();

        await telemetryService.setOrgGroupProperties(
          usage.map(({ rootOrgId, cas, internalCas, activeCertificates, wildcardCertificates }) => ({
            organizationId: rootOrgId,
            properties: {
              pki_active_certificates: activeCertificates,
              pki_wildcard_certificates: wildcardCertificates,
              pki_internal_cas: internalCas,
              pki_cas: cas,
              pki_usage_counted_at: countedAt
            }
          }))
        );
        logger.info(`telemetry: updated PKI org usage [orgCount=${usage.length}]`);
      }
    });
  };

  const startPamOrgUsageJob = () => {
    if (!postHog) return;

    cronJob.register({
      name: CronJobName.TelemetryPamOrgUsage,
      pattern: "0 3 * * *",
      runHashTtlS: 3 * 24 * 60 * 60,
      handlerTimeoutMs: PAM_ORG_USAGE_HANDLER_TIMEOUT_MS,
      leaseDurationMs: PAM_ORG_USAGE_HANDLER_TIMEOUT_MS,
      handler: async () => {
        const usage = await pamAccountDAL.getUsageByRootOrg();
        const countedAt = new Date().toISOString();

        // A root org drops out of the usage once its last PAM project is gone (deleting the sub-org that held it),
        // and PostHog keeps a group's properties until they are overwritten, so zero every org reported last run
        // that is missing now.
        const reportedOrgIds = new Set(usage.map(({ rootOrgId }) => rootOrgId));
        const previousOrgIds = JSON.parse(
          (await keyStore.getItem(KeyStorePrefixes.TelemetryPamOrgUsageReportedOrgs)) || "[]"
        ) as string[];
        const droppedOrgIds = previousOrgIds.filter((orgId) => !reportedOrgIds.has(orgId));

        await telemetryService.setOrgGroupProperties([
          ...usage.map(({ rootOrgId, ...counts }) => ({
            organizationId: rootOrgId,
            properties: buildPamOrgUsageProperties({ ...counts, countedAt })
          })),
          ...droppedOrgIds.map((orgId) => ({
            organizationId: orgId,
            properties: buildPamOrgUsageProperties({
              accounts: 0,
              accountsByType: {},
              rotatingAccounts: 0,
              accountsWithSessionsLast30Days: 0,
              countedAt
            })
          }))
        ]);
        await keyStore.setItemWithExpiry(
          KeyStorePrefixes.TelemetryPamOrgUsageReportedOrgs,
          KeyStoreTtls.TelemetryPamOrgUsageReportedOrgsInSeconds,
          JSON.stringify([...reportedOrgIds])
        );
        logger.info(
          `telemetry: updated PAM org usage [orgCount=${usage.length}] [droppedOrgCount=${droppedOrgIds.length}]`
        );
      }
    });
  };

  logger.info("telemetry queue service initialized");

  return {
    startTelemetryCheck,
    startAggregatedEventsJob,
    startPkiOrgUsageJob,
    startPamOrgUsageJob
  };
};
