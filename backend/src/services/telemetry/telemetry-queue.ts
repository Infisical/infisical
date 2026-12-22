import { PostHog } from "posthog-node";

import { ProjectType } from "@app/db/schemas";
import { TCertManagerService } from "@app/domains/certificates/cert-manager/ce/module";
import { TGatewayReadService, TGatewayRootOrgUsage } from "@app/domains/platform/gateway/ce/module";
import { TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";
import { TProjectsService } from "@app/domains/platform/projects/ce/module";
import { TPamAccountDALFactory, TPamRootOrgUsage } from "@app/ee/services/pam-account/pam-account-dal";
import { PamAccountType } from "@app/ee/services/pam/pam-enums";
import { KeyStorePrefixes, TKeyStoreFactory } from "@app/keystore/keystore";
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

const AGGREGATED_EVENTS_INTERVAL_MINUTES = 10;
const AGGREGATED_EVENTS_INTERVAL_MS = AGGREGATED_EVENTS_INTERVAL_MINUTES * 60 * 1000;
const AGGREGATED_EVENTS_HANDLER_TIMEOUT_MS = 8 * 60 * 1000;
const AGGREGATED_EVENTS_DRAIN_BUDGET_MS = 7 * 60 * 1000;
const AGGREGATED_EVENTS_NEXT_FIRE_MARGIN_MS = 15 * 1000;
const PKI_ORG_USAGE_HANDLER_TIMEOUT_MS = 15 * 60 * 1000;
const PAM_ORG_USAGE_HANDLER_TIMEOUT_MS = 15 * 60 * 1000;
const GATEWAY_ORG_USAGE_HANDLER_TIMEOUT_MS = 15 * 60 * 1000;
const ORG_USAGE_BATCH_SIZE = 1000;
const PAM_MEMBER_COUNT_CONCURRENCY = 5;

type TOrgUsage = { organizationId: string; properties: Record<string, unknown> };

type TPamOrgUsage = Omit<TPamRootOrgUsage, "rootOrgId"> & { memberUsers: number; memberIdentities: number };

const ZERO_PAM_ORG_USAGE: TPamOrgUsage = {
  accounts: 0,
  accountsByType: {},
  rotatingAccounts: 0,
  accountsWithSessionsLast30Days: 0,
  usersWithSessionsLast30Days: 0,
  identitiesWithSessionsLast30Days: 0,
  memberUsers: 0,
  memberIdentities: 0
};

// Every type is written on every run, zero included, so a type an org stops using doesn't keep its last count.
const buildPamOrgUsageProperties = ({
  accounts,
  accountsByType,
  rotatingAccounts,
  accountsWithSessionsLast30Days,
  usersWithSessionsLast30Days,
  identitiesWithSessionsLast30Days,
  memberUsers,
  memberIdentities,
  countedAt
}: TPamOrgUsage & { countedAt: string }) => ({
  pam_accounts: accounts,
  ...Object.fromEntries(
    Object.values(PamAccountType).map((type) => [
      `pam_accounts_${type.replaceAll("-", "_")}`,
      accountsByType[type] ?? 0
    ])
  ),
  pam_accounts_rotating: rotatingAccounts,
  pam_accounts_with_sessions_30d: accountsWithSessionsLast30Days,
  pam_member_users: memberUsers,
  pam_member_identities: memberIdentities,
  pam_users_with_sessions_30d: usersWithSessionsLast30Days,
  pam_identities_with_sessions_30d: identitiesWithSessionsLast30Days,
  pam_usage_counted_at: countedAt
});

const ZERO_GATEWAY_ORG_USAGE: Omit<TGatewayRootOrgUsage, "rootOrgId"> = {
  gateways: 0,
  reachableGateways: 0,
  directOnlyGateways: 0,
  relayOnlyGateways: 0,
  directAndRelayGateways: 0,
  gatewaysWithUnreportedCliVersion: 0,
  gatewaysWithUnknownCliVersion: 0,
  oldestCliVersion: null,
  newestCliVersion: null
};

const buildGatewayOrgUsageProperties = ({
  gateways,
  reachableGateways,
  directOnlyGateways,
  relayOnlyGateways,
  directAndRelayGateways,
  gatewaysWithUnreportedCliVersion,
  gatewaysWithUnknownCliVersion,
  oldestCliVersion,
  newestCliVersion,
  countedAt
}: Omit<TGatewayRootOrgUsage, "rootOrgId"> & { countedAt: string }) => ({
  gateways,
  gateways_reachable: reachableGateways,
  gateways_direct_only: directOnlyGateways,
  gateways_relay_only: relayOnlyGateways,
  gateways_direct_and_relay: directAndRelayGateways,
  gateways_cli_version_unreported: gatewaysWithUnreportedCliVersion,
  gateways_cli_version_unknown: gatewaysWithUnknownCliVersion,
  gateway_cli_version_oldest: oldestCliVersion,
  gateway_cli_version_newest: newestCliVersion,
  gateway_usage_counted_at: countedAt
});

type TTelemetryQueueServiceFactoryDep = {
  instanceConfigService: TInstanceConfigService;
  cronJob: TCronJobFactory;
  keyStore: Pick<TKeyStoreFactory, "getItem" | "getItemPrimary" | "deleteItem" | "setItem">;
  telemetryDAL: TTelemetryDALFactory;
  certManagerService: TCertManagerService;
  pamAccountDAL: Pick<TPamAccountDALFactory, "getUsageByRootOrg">;
  gatewayReadService: Pick<TGatewayReadService, "getUsageByRootOrg">;
  projectsService: Pick<TProjectsService, "countProjectIdentitiesByKind">;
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
  gatewayReadService,
  projectsService,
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
      pattern: `*/${AGGREGATED_EVENTS_INTERVAL_MINUTES} * * * *`,
      runHashTtlS: 60 * 60,
      handlerTimeoutMs: AGGREGATED_EVENTS_HANDLER_TIMEOUT_MS,
      leaseDurationMs: AGGREGATED_EVENTS_HANDLER_TIMEOUT_MS,
      handler: async () => {
        const now = Date.now();
        const nextFireAt = (Math.floor(now / AGGREGATED_EVENTS_INTERVAL_MS) + 1) * AGGREGATED_EVENTS_INTERVAL_MS;
        await telemetryService.processAggregatedEvents({
          deadlineAt: Math.min(
            now + AGGREGATED_EVENTS_DRAIN_BUDGET_MS,
            nextFireAt - AGGREGATED_EVENTS_NEXT_FIRE_MARGIN_MS
          )
        });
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

  // The shared telemetry client sends in the background once 20 messages are queued and only logs a batch PostHog
  // refuses, so each run gets its own client that sends only on flush(), which rejects when a batch is refused.
  const sendOrgUsage = async (orgs: TOrgUsage[]) => {
    const client = new PostHog(appCfg.POSTHOG_PROJECT_API_KEY, {
      host: appCfg.POSTHOG_HOST,
      flushAt: ORG_USAGE_BATCH_SIZE + 1,
      maxQueueSize: ORG_USAGE_BATCH_SIZE + 1,
      flushInterval: 0
    });

    for (let i = 0; i < orgs.length; i += ORG_USAGE_BATCH_SIZE) {
      orgs.slice(i, i + ORG_USAGE_BATCH_SIZE).forEach(({ organizationId, properties }) => {
        client.groupIdentify({ groupType: "organization", groupKey: organizationId, properties });
      });
      // eslint-disable-next-line no-await-in-loop
      await client.flush();
    }
  };

  // PostHog keeps a group's properties until they are overwritten, so an org reported last run that is missing now
  // gets zeros. Every org about to be sent is stored first, since PostHog can accept one batch and refuse a later
  // one, and the list drops an org only once a run that sent its zeros succeeds. The list never expires, like the
  // properties it tracks, and is read from the primary so a lagging replica can't hide an org.
  const reportOrgUsage = async ({
    reportedOrgsKey,
    orgs,
    zeroProperties
  }: {
    reportedOrgsKey: string;
    orgs: TOrgUsage[];
    zeroProperties: Record<string, unknown>;
  }) => {
    const saveReportedOrgIds = (orgIds: Set<string>) => keyStore.setItem(reportedOrgsKey, JSON.stringify([...orgIds]));

    const reportedOrgIds = new Set(orgs.map(({ organizationId }) => organizationId));
    const previousOrgIds = JSON.parse((await keyStore.getItemPrimary(reportedOrgsKey)) || "[]") as string[];
    const droppedOrgIds = previousOrgIds.filter((orgId) => !reportedOrgIds.has(orgId));

    await saveReportedOrgIds(new Set([...previousOrgIds, ...reportedOrgIds]));
    await sendOrgUsage([
      ...orgs,
      ...droppedOrgIds.map((organizationId) => ({ organizationId, properties: zeroProperties }))
    ]);
    await saveReportedOrgIds(reportedOrgIds);

    return { orgCount: reportedOrgIds.size, droppedOrgCount: droppedOrgIds.length };
  };

  // Counted the way PAM bills identities (pam_identities): direct and group members, sub-orgs included.
  const countPamMembers = async (rootOrgIds: string[]) => {
    const members = new Map<string, { users: number; identities: number }>();
    for (let i = 0; i < rootOrgIds.length; i += PAM_MEMBER_COUNT_CONCURRENCY) {
      const chunk = rootOrgIds.slice(i, i + PAM_MEMBER_COUNT_CONCURRENCY);
      // eslint-disable-next-line no-await-in-loop
      const counts = await Promise.all(
        chunk.map((rootOrgId) => projectsService.countProjectIdentitiesByKind(ProjectType.PAM, rootOrgId))
      );
      chunk.forEach((rootOrgId, index) => members.set(rootOrgId, counts[index]));
    }
    return members;
  };

  const startPamOrgUsageJob = () => {
    if (!appCfg.INFISICAL_CLOUD || !postHog) return;

    cronJob.register({
      name: CronJobName.TelemetryPamOrgUsage,
      pattern: "0 3 * * *",
      runHashTtlS: 3 * 24 * 60 * 60,
      handlerTimeoutMs: PAM_ORG_USAGE_HANDLER_TIMEOUT_MS,
      leaseDurationMs: PAM_ORG_USAGE_HANDLER_TIMEOUT_MS,
      handler: async () => {
        const usage = await pamAccountDAL.getUsageByRootOrg();
        const members = await countPamMembers(usage.map(({ rootOrgId }) => rootOrgId));
        const countedAt = new Date().toISOString();

        const { orgCount, droppedOrgCount } = await reportOrgUsage({
          reportedOrgsKey: KeyStorePrefixes.TelemetryPamOrgUsageReportedOrgs,
          orgs: usage.map(({ rootOrgId, ...counts }) => ({
            organizationId: rootOrgId,
            properties: buildPamOrgUsageProperties({
              ...counts,
              memberUsers: members.get(rootOrgId)?.users ?? 0,
              memberIdentities: members.get(rootOrgId)?.identities ?? 0,
              countedAt
            })
          })),
          zeroProperties: buildPamOrgUsageProperties({ ...ZERO_PAM_ORG_USAGE, countedAt })
        });
        logger.info(`telemetry: updated PAM org usage [orgCount=${orgCount}] [droppedOrgCount=${droppedOrgCount}]`);
      }
    });
  };

  const startGatewayOrgUsageJob = () => {
    if (!appCfg.INFISICAL_CLOUD || !postHog) return;

    cronJob.register({
      name: CronJobName.TelemetryGatewayOrgUsage,
      pattern: "0 4 * * *",
      runHashTtlS: 3 * 24 * 60 * 60,
      handlerTimeoutMs: GATEWAY_ORG_USAGE_HANDLER_TIMEOUT_MS,
      leaseDurationMs: GATEWAY_ORG_USAGE_HANDLER_TIMEOUT_MS,
      handler: async () => {
        const usage = await gatewayReadService.getUsageByRootOrg();
        const countedAt = new Date().toISOString();

        const { orgCount, droppedOrgCount } = await reportOrgUsage({
          reportedOrgsKey: KeyStorePrefixes.TelemetryGatewayOrgUsageReportedOrgs,
          orgs: usage.map(({ rootOrgId, ...counts }) => ({
            organizationId: rootOrgId,
            properties: buildGatewayOrgUsageProperties({ ...counts, countedAt })
          })),
          zeroProperties: buildGatewayOrgUsageProperties({ ...ZERO_GATEWAY_ORG_USAGE, countedAt })
        });
        logger.info(`telemetry: updated gateway org usage [orgCount=${orgCount}] [droppedOrgCount=${droppedOrgCount}]`);
      }
    });
  };

  logger.info("telemetry queue service initialized");

  return {
    startTelemetryCheck,
    startAggregatedEventsJob,
    startPkiOrgUsageJob,
    startPamOrgUsageJob,
    startGatewayOrgUsageJob
  };
};
