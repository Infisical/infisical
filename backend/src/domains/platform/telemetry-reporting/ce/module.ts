import type { TCertManagerService } from "@app/domains/certificates/cert-manager/ce/module";
import type { TDomainCron } from "@app/domains/lib/jobs";
import type { TDomainKeyStore } from "@app/domains/lib/key-store";
import type { TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";
import type { TOrganizationsService } from "@app/domains/platform/organizations/ce/module";
import type {
  TGroupPropertiesService,
  TSecretActivityService,
  TTelemetryService
} from "@app/domains/platform/telemetry-core/ce/module";

import { ReportedOrgsCache } from "./data-access/reported-orgs-cache";
import type { TGatewayOrgUsageReader, TPamOrgUsageService } from "./services/dependencies";
import {
  InstanceStatsService,
  type TInstanceCountServices,
  type TInstanceStatsService
} from "./services/instance-stats/service";
import { OrgUsageService, type TOrgUsageService } from "./services/org-usage/service";

export type { TInstanceCountServices, TInstanceStatsService } from "./services/instance-stats/service";
export type { TOrgUsageService } from "./services/org-usage/service";

const RUN_HASH_TTL_S = 3 * 24 * 60 * 60;
const ORG_USAGE_TIMEOUT_MS = 15 * 60 * 1000;

export type TTelemetryReportingDeps = {
  keyStore: TDomainKeyStore;
  cronJob: TDomainCron;
  telemetryService: TTelemetryService;
  groupPropertiesService: TGroupPropertiesService;
  secretActivityService: TSecretActivityService;
  instanceConfigService: TInstanceConfigService;
  organizationsService: TOrganizationsService;
  instanceCounts: TInstanceCountServices;
  certManagerService: TCertManagerService;
  pamOrgUsageService: TPamOrgUsageService;
  gatewayReadService: TGatewayOrgUsageReader;
  config: {
    isTelemetryEnabled: boolean;
    isProductionMode: boolean;
    // INFISICAL_CLOUD, not "has a License Server key": a dedicated instance has the key too.
    isInfisicalCloud: boolean;
    infisicalVersion?: string;
  };
};

// The scheduled reports to PostHog that read other domains. Built last, and no domain imports it.
export class TelemetryReportingModule {
  readonly instanceStatsService: TInstanceStatsService;

  readonly orgUsageService: TOrgUsageService;

  constructor(private readonly deps: TTelemetryReportingDeps) {
    this.instanceStatsService = new InstanceStatsService(
      deps.instanceCounts,
      deps.organizationsService,
      deps.instanceConfigService,
      deps.secretActivityService,
      deps.telemetryService,
      deps.config.infisicalVersion
    );
    this.orgUsageService = new OrgUsageService(
      deps.certManagerService,
      deps.pamOrgUsageService,
      deps.gatewayReadService,
      deps.groupPropertiesService,
      new ReportedOrgsCache(deps.keyStore)
    );
  }

  start(): void {
    const { isTelemetryEnabled, isProductionMode, isInfisicalCloud } = this.deps.config;
    if (!isTelemetryEnabled || !isProductionMode) return;

    this.registerOrgUsage("telemetry-pki-org-usage", "0 2 * * *", () => this.orgUsageService.reportPki());
    if (isInfisicalCloud) {
      this.registerOrgUsage("telemetry-pam-org-usage", "0 3 * * *", () => this.orgUsageService.reportPam());
      this.registerOrgUsage("telemetry-gateway-org-usage", "0 4 * * *", () => this.orgUsageService.reportGateways());
    } else {
      this.deps.cronJob.register({
        name: "telemetry-instance-stats",
        pattern: "0 0 * * *",
        runHashTtlS: RUN_HASH_TTL_S,
        handler: async () => this.instanceStatsService.report()
      });
    }
  }

  private registerOrgUsage(name: string, pattern: string, report: () => Promise<void>): void {
    this.deps.cronJob.register({
      name,
      pattern,
      runHashTtlS: RUN_HASH_TTL_S,
      handlerTimeoutMs: ORG_USAGE_TIMEOUT_MS,
      leaseDurationMs: ORG_USAGE_TIMEOUT_MS,
      handler: report
    });
  }
}
