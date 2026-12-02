import type { TDomainCron, TDomainQueue } from "@app/domains/lib/jobs";
import type { TDomainKeyStore } from "@app/domains/lib/key-store";
import type { startLocalRefresh } from "@app/lib/cron/local-refresh";
import { logger } from "@app/lib/logger";

import { InstanceEntitlementsCache } from "./data-access/instance-entitlements-cache";
import { PlanCache } from "./data-access/plan-cache";
import { UsageReportCache } from "./data-access/usage-report-cache";
import { InstanceEntitlements } from "./models/instance-entitlements";
import { TLicenseDependents, TLicensePolicyService, TLicenseServer } from "./services/dependencies";
import { LicenseDependents } from "./services/helpers/license-dependents";
import { UsageQueue, UsageQueues } from "./services/helpers/usage-queue";
import { LicenseService, TLicenseService } from "./services/license/service";
import { TUsageMeteringService, UsageMeteringService } from "./services/usage-metering/service";
import { TUsageReportService, UsageReportService } from "./services/usage-report/service";

export * from "./models/instance-entitlements";
export * from "./models/meter";
export * from "./models/plan";
export * from "./models/seat-usage";
export type { TLicenseService, TRefreshPlanOptions } from "./services/license/service";
export { BlocklistEntryType } from "./services/helpers/license-server-types";
export type {
  TBlocklistEntry,
  TCatalogProduct,
  TEntitlementOrg,
  TLicenseServerBilling,
  TLicenseServerBlocklist,
  TProductLineItem,
  TSubscriptionPreviewPayload,
  TSubscriptionResponse
} from "./services/helpers/license-server-types";
export type {
  TLicenseDependents,
  TLicenseOrgDirectory,
  TLicensePolicyService,
  TLicenseServer,
  TPlanCache,
  TUsageAttribution,
  TUsageBreakdown,
  TProductCountMeterKey,
  TProductUsageCounters,
  TUsageCounter,
  TUsageReportCache
} from "./services/dependencies";
export type { TUsageMeteringService } from "./services/usage-metering/service";
export type { TMeteringEventInput } from "./services/usage-metering/service";

export type TLicenseDeps = {
  keyStore: TDomainKeyStore;
  queueService: TDomainQueue;
  cronJob: TDomainCron;
  isProductionMode: boolean;
  // Injected because the timer module must not load with this one.
  startLocalRefresh: typeof startLocalRefresh;
  // From EE. Required: CE has no defaults of its own.
  licensePolicyService: TLicensePolicyService;
  licenseServer: TLicenseServer;
  // The plan cache's clock; tests pass the key store's.
  now?: () => number;
};

export class LicenseModule {
  readonly licenseService: TLicenseService;

  readonly usageMeteringService: TUsageMeteringService;

  private readonly dependents = new LicenseDependents();

  private readonly usageReportService: TUsageReportService;

  static async create(deps: TLicenseDeps): Promise<LicenseModule> {
    const instanceEntitlements = await deps.licensePolicyService.resolveInstanceEntitlements();
    logger.info(`Instance type: ${instanceEntitlements.instanceType}`);
    return new LicenseModule(deps, instanceEntitlements);
  }

  private constructor(
    private readonly deps: TLicenseDeps,
    instanceEntitlements: InstanceEntitlements
  ) {
    const { keyStore, licensePolicyService, licenseServer } = deps;
    const usageReportCache = new UsageReportCache(keyStore);

    const usageQueue = new UsageQueue(deps.queueService, licenseServer, usageReportCache, this.dependents.counters);

    this.licenseService = new LicenseService(
      new InstanceEntitlementsCache(instanceEntitlements),
      new PlanCache(keyStore, deps.now),
      usageQueue,
      this.dependents.orgDirectory,
      licensePolicyService,
      licenseServer
    );
    this.usageMeteringService = new UsageMeteringService(
      this.dependents.counters,
      usageQueue,
      this.licenseService,
      this.dependents.orgDirectory
    );
    this.usageReportService = new UsageReportService(
      this.dependents.counters,
      usageReportCache,
      usageQueue,
      this.licenseService,
      licenseServer,
      this.dependents.orgDirectory
    );
  }

  // License is built before the domains that own org and usage data, so createDomains hands it what it needs from
  // them here, once, after they are built. It checks the set is complete now; start() refuses to run without it.
  register(dependents: TLicenseDependents): void {
    this.dependents.register(dependents);
  }

  usageDimensions(): string[] {
    return this.dependents.counters.all().map((counter) => counter.meter.key);
  }

  // Call once at boot. Counts are DB-heavy, so the usage worker is rate limited to spare the read replica.
  start(): void {
    if (!this.dependents.isRegistered()) {
      throw new Error(
        "License's dependents were never registered. Call license.register in createDomains before license.start."
      );
    }
    this.deps.queueService.start(
      UsageQueues.usageEvent,
      (job) => this.usageReportService.handleUsageEvent(job.data.orgId, job.data.dimensionKey),
      { concurrency: 5, limiter: { max: 50, duration: 1000 } }
    );
    this.deps.queueService.start(
      UsageQueues.meteringEvent,
      (job) => this.usageReportService.handleMeteringEvents(job.data.orgId, job.data.events),
      { concurrency: 5 }
    );

    this.deps.cronJob.register({
      name: "license-usage-flush",
      pattern: "0 0 * * *",
      runHashTtlS: 60 * 60,
      enabled: !this.licenseService.getInstanceEntitlements().isCloud() && !this.deps.licensePolicyService.isOffline(),
      handler: async () => this.usageReportService.flushInstanceUsage()
    });
  }

  // The task throws on failure so startLocalRefresh logs a failed run; the last entitlements stay until one succeeds.
  startBackgroundSync() {
    if (!this.deps.isProductionMode || !this.deps.licensePolicyService.hasOnlineLicense()) return undefined;
    logger.info("Setting up background sync process to refresh the instance license from License Server v2");
    return this.deps.startLocalRefresh({
      name: "self-hosted-license-sync",
      intervalMs: 10 * 60 * 1000,
      task: () => this.licenseService.refreshInstanceEntitlements()
    });
  }
}
