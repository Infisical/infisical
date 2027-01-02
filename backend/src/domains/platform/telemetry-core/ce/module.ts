import type { TDomainCron } from "@app/domains/lib/jobs";
import type { TDomainKeyStore } from "@app/domains/lib/key-store";
import type { TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";
import type { TLicenseService } from "@app/domains/platform/license/ce/module";
import type { TOrganizationsService } from "@app/domains/platform/organizations/ce/module";

import { HubSpotClient } from "./clients/hubspot/client";
import { LoopsClient } from "./clients/loops/client";
import { OtelMetricsClient } from "./clients/otel-metrics/client";
import { PostHogClientFactory } from "./clients/posthog/client";
import { AggregatedEventBuffer } from "./data-access/aggregated-event-buffer";
import { SecretActivityCache } from "./data-access/secret-activity-cache";
import { TelemetryDedupCache } from "./data-access/telemetry-dedup-cache";
import type {
  TCurrentOrgName,
  TEmailDomainService,
  TProductAnalyticsClient,
  TProductAnalyticsClientFactory
} from "./services/dependencies";
import { EventAggregationService, type TEventAggregationService } from "./services/event-aggregation/service";
import { GroupPropertiesService, type TGroupPropertiesService } from "./services/group-properties/service";
import { InstanceIdResolver } from "./services/helpers/instance-id-resolver";
import { RangePublisher } from "./services/helpers/range-publisher";
import { RangeReader } from "./services/helpers/range-reader";
import { SecretActivityService, type TSecretActivityService } from "./services/secret-activity/service";
import { SignUpMarketingService, type TSignUpMarketingService } from "./services/sign-up-marketing/service";
import { TelemetryService, type TTelemetryService } from "./services/telemetry/service";

export { PkiAlertScope, SignupAttributionType, SignupSource } from "./models/catalog";
export type * from "./models/catalog";
export type { TCurrentOrgName, TOrgGroupProperties } from "./services/dependencies";
export type { TEventAggregationService } from "./services/event-aggregation/service";
export type { TGroupPropertiesService } from "./services/group-properties/service";
export type { TSecretActivityService } from "./services/secret-activity/service";
export type { TSignUpMarketingService } from "./services/sign-up-marketing/service";
export type { TTelemetryService } from "./services/telemetry/service";

const AGGREGATION_INTERVAL_MINUTES = 10;
const AGGREGATION_INTERVAL_MS = AGGREGATION_INTERVAL_MINUTES * 60 * 1000;
const AGGREGATION_HANDLER_TIMEOUT_MS = 8 * 60 * 1000;
// Short of the handler timeout and of the next fire: a timed-out run isn't retried, and two runs draining one shard
// publish it twice.
const AGGREGATION_DRAIN_BUDGET_MS = 7 * 60 * 1000;
const AGGREGATION_NEXT_FIRE_MARGIN_MS = 15 * 1000;

const aggregationDeadline = (now: number) => {
  const nextFireAt = (Math.floor(now / AGGREGATION_INTERVAL_MS) + 1) * AGGREGATION_INTERVAL_MS;
  return Math.min(now + AGGREGATION_DRAIN_BUDGET_MS, nextFireAt - AGGREGATION_NEXT_FIRE_MARGIN_MS);
};

export type TTelemetryCoreConfig = {
  isTelemetryEnabled: boolean;
  isProductionMode: boolean;
  // INFISICAL_CLOUD, not "has a License Server key": a dedicated instance has the key too.
  isInfisicalCloud: boolean;
  isDedicated: boolean;
  region?: string;
  siteUrl?: string;
  postHog: { apiKey: string; host: string };
  loopsApiKey?: string;
  hubSpot: { portalId?: string; signupFormId?: string };
};

export type TTelemetryCoreDeps = {
  keyStore: TDomainKeyStore;
  cronJob: TDomainCron;
  licenseService: TLicenseService;
  instanceConfigService: TInstanceConfigService;
  organizationsService: TOrganizationsService;
  emailDomainService: TEmailDomainService;
  currentOrgName: TCurrentOrgName;
  config: TTelemetryCoreConfig;
  // Replaces PostHog in tests.
  clientFactory?: TProductAnalyticsClientFactory;
};

// The product analytics every domain records through. It knows no product: reports that read other domains are in the
// Telemetry Reporting domain.
export class TelemetryCoreModule {
  readonly telemetryService: TTelemetryService;

  readonly groupPropertiesService: TGroupPropertiesService;

  readonly secretActivityService: TSecretActivityService;

  readonly signUpMarketingService: TSignUpMarketingService;

  readonly eventAggregationService: TEventAggregationService;

  private readonly sharedClient: TProductAnalyticsClient | null;

  constructor(private readonly deps: TTelemetryCoreDeps) {
    const { keyStore, licenseService, instanceConfigService, config } = deps;
    const clientFactory = deps.clientFactory ?? new PostHogClientFactory(config.postHog);
    this.sharedClient = config.isTelemetryEnabled ? clientFactory.createShared() : null;

    const buffer = new AggregatedEventBuffer(keyStore);
    const dedupCache = new TelemetryDedupCache(keyStore);
    const instanceIdResolver = new InstanceIdResolver(instanceConfigService, config.isInfisicalCloud);

    this.secretActivityService = new SecretActivityService(new SecretActivityCache(keyStore));
    this.groupPropertiesService = new GroupPropertiesService(
      this.sharedClient,
      clientFactory,
      dedupCache,
      licenseService,
      deps.organizationsService,
      deps.emailDomainService,
      { isDedicated: config.isDedicated, region: config.region }
    );
    this.telemetryService = new TelemetryService(
      this.sharedClient,
      clientFactory,
      buffer,
      dedupCache,
      this.groupPropertiesService,
      this.secretActivityService,
      instanceIdResolver,
      deps.currentOrgName,
      config.isInfisicalCloud
    );
    this.eventAggregationService = new EventAggregationService(
      config.isTelemetryEnabled,
      buffer,
      new RangeReader(buffer),
      new RangePublisher(clientFactory, this.groupPropertiesService, instanceIdResolver),
      new OtelMetricsClient()
    );

    const { loopsApiKey, siteUrl, isProductionMode } = config;
    const { portalId, signupFormId } = config.hubSpot;
    this.signUpMarketingService = new SignUpMarketingService(
      isProductionMode && loopsApiKey ? new LoopsClient(loopsApiKey) : null,
      isProductionMode && portalId && signupFormId ? new HubSpotClient({ portalId, signupFormId, siteUrl }) : null,
      licenseService
    );
  }

  start(): void {
    const { config, cronJob } = this.deps;
    if (!config.isProductionMode) return;
    if (!config.isTelemetryEnabled) {
      // eslint-disable-next-line no-console
      console.log(`
To improve, Infisical collects telemetry data about general usage.
This helps us understand how the product is doing and guide our product development to create the best possible platform; it also helps us demonstrate growth as we support Infisical as open-source software.
To opt into telemetry, you can set "TELEMETRY_ENABLED=true" within the environment variables.
`);
      return;
    }

    cronJob.register({
      name: "telemetry-aggregated-events",
      pattern: `*/${AGGREGATION_INTERVAL_MINUTES} * * * *`,
      runHashTtlS: 60 * 60,
      handlerTimeoutMs: AGGREGATION_HANDLER_TIMEOUT_MS,
      leaseDurationMs: AGGREGATION_HANDLER_TIMEOUT_MS,
      handler: async () =>
        this.eventAggregationService.publishBufferedEvents({ deadlineAt: aggregationDeadline(Date.now()) })
    });
  }

  // Sends what the shared client still holds.
  async stop(): Promise<void> {
    await this.sharedClient?.shutdown();
  }
}
