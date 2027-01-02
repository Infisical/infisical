import type { TTelemetryEvent, TTelemetryInstanceStatsEvent } from "../models/catalog";
import type { TTelemetryService, TTelemetryUserProperties } from "../services/telemetry/service";

export class FakeTelemetryService implements TTelemetryService {
  readonly events: TTelemetryEvent[] = [];

  readonly identifiedUsers: { distinctId: string; properties: TTelemetryUserProperties }[] = [];

  readonly identifiedIdentities: { identityId: string; properties: { name?: string; authMethod?: string } }[] = [];

  readonly instanceStats: { instanceId: string; stats: TTelemetryInstanceStatsEvent["properties"] }[] = [];

  async record(event: TTelemetryEvent): Promise<void> {
    this.events.push(event);
  }

  async identifyUser(distinctId: string, properties: TTelemetryUserProperties): Promise<void> {
    this.identifiedUsers.push({ distinctId, properties });
  }

  async identifyIdentity(identityId: string, properties: { name?: string; authMethod?: string }): Promise<void> {
    this.identifiedIdentities.push({ identityId, properties });
  }

  recordInstanceStats(input: { instanceId: string; stats: TTelemetryInstanceStatsEvent["properties"] }): void {
    this.instanceStats.push(input);
  }
}
