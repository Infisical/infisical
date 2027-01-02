import { logger } from "@app/lib/logger";
import { TelemetryEventType } from "@app/lib/telemetry/telemetry-event-type";

import { AggregationShard } from "../../models/aggregation-shard";
import type { TTelemetryEvent, TTelemetryInstanceStatsEvent } from "../../models/catalog";
import { AGGREGATED_EVENT_TYPES } from "../../models/event-aggregate";
import type {
  TAggregatedEventBuffer,
  TCurrentOrgName,
  TProductAnalyticsClient,
  TProductAnalyticsClientFactory,
  TTelemetryDedupCache
} from "../dependencies";
import type { TGroupPropertiesService } from "../group-properties/service";
import type { InstanceIdResolver } from "../helpers/instance-id-resolver";
import type { TSecretActivityService } from "../secret-activity/service";

export type TTelemetryUserProperties = {
  email?: string;
  username?: string;
  userId?: string;
  firstName?: string;
  lastName?: string;
  isMfaEnabled?: boolean;
  isEmailVerified?: boolean;
  superAdmin?: boolean;
};

// Every method does nothing when telemetry is disabled.
export type TTelemetryService = {
  record(event: TTelemetryEvent): Promise<void>;
  // At most once a day per distinctId, unless skipDedup is set.
  identifyUser(
    distinctId: string,
    properties: TTelemetryUserProperties,
    options?: { skipDedup?: boolean }
  ): Promise<void>;
  // At most once a day per identity and auth method.
  identifyIdentity(identityId: string, properties: { name?: string; authMethod?: string }): Promise<void>;
  recordInstanceStats(input: { instanceId: string; stats: TTelemetryInstanceStatsEvent["properties"] }): void;
};

export class TelemetryService implements TTelemetryService {
  constructor(
    private readonly sharedClient: TProductAnalyticsClient | null,
    private readonly clientFactory: TProductAnalyticsClientFactory,
    private readonly buffer: TAggregatedEventBuffer,
    private readonly dedupCache: TTelemetryDedupCache,
    private readonly groupPropertiesService: TGroupPropertiesService,
    private readonly secretActivityService: TSecretActivityService,
    private readonly instanceIdResolver: InstanceIdResolver,
    private readonly currentOrgName: TCurrentOrgName,
    private readonly isInfisicalCloud: boolean
  ) {}

  async record(event: TTelemetryEvent): Promise<void> {
    if (!this.sharedClient) return;
    if (!this.isInfisicalCloud) await this.secretActivityService.countEvent(event);
    if (event.dedup && !(await this.dedupCache.claimEvent(event.dedup))) return;

    if (AGGREGATED_EVENT_TYPES.includes(event.event)) await this.bufferEvent(event);
    else await this.captureEvent(this.sharedClient, event);
  }

  async identifyUser(
    distinctId: string,
    properties: TTelemetryUserProperties,
    { skipDedup }: { skipDedup?: boolean } = {}
  ): Promise<void> {
    if (!this.sharedClient || !distinctId) return;
    if (!skipDedup && !(await this.dedupCache.claimUserIdentify(distinctId))) return;
    TelemetryService.identify(this.sharedClient, distinctId, properties);
  }

  async identifyIdentity(identityId: string, properties: { name?: string; authMethod?: string }): Promise<void> {
    if (!this.sharedClient || !identityId) return;
    if (!(await this.dedupCache.claimIdentityIdentify({ identityId, authMethod: properties.authMethod }))) return;
    TelemetryService.identify(this.sharedClient, `identity-${identityId}`, {
      ...properties,
      actorType: "identity",
      ...(properties.name ? { name: `[Machine Identity] ${properties.name}` } : {})
    });
  }

  recordInstanceStats({
    instanceId,
    stats
  }: {
    instanceId: string;
    stats: TTelemetryInstanceStatsEvent["properties"];
  }): void {
    if (!this.sharedClient) return;
    this.clientFactory
      .createImmediate()
      .capture({ event: TelemetryEventType.TelemetryInstanceStats, distinctId: instanceId, properties: stats });
  }

  private async bufferEvent(event: TTelemetryEvent): Promise<void> {
    const organizationName = this.orgNameOf(event);
    await this.buffer.append(AggregationShard.forDistinctId(event.event, event.distinctId), {
      distinctId: event.distinctId,
      event: event.event,
      properties: TelemetryService.propertiesOf(event),
      organizationId: event.organizationId,
      ...(organizationName ? { organizationName } : {})
    });
  }

  private async captureEvent(client: TProductAnalyticsClient, event: TTelemetryEvent): Promise<void> {
    const { organizationId, distinctId, anonymous } = event;
    // PostHog sends a group update as an event of its own, which would create the person an anonymous event avoids.
    if (organizationId && !anonymous) {
      void this.groupPropertiesService.refreshHourly(client, {
        organizationId,
        organizationName: this.orgNameOf(event),
        distinctId
      });
    }

    const instanceId = await this.instanceIdResolver.resolve();
    client.capture({
      event: event.event,
      distinctId,
      properties: {
        ...TelemetryService.propertiesOf(event),
        ...(anonymous ? { $process_person_profile: false } : {}),
        ...(instanceId ? { instanceId } : {})
      },
      ...(organizationId ? { organizationId } : {})
    });
  }

  private static propertiesOf({ properties, channel }: TTelemetryEvent): Record<string, unknown> {
    return channel ? { ...properties, channel } : properties;
  }

  private orgNameOf(event: TTelemetryEvent): string | undefined {
    return event.organizationName ?? this.currentOrgName();
  }

  private static identify(
    client: TProductAnalyticsClient,
    distinctId: string,
    properties: Record<string, unknown>
  ): void {
    try {
      client.identify({ distinctId, properties });
    } catch (error) {
      logger.error(error, `Failed to identify a PostHog person [distinctId=${distinctId}]`);
    }
  }
}
