import { v5 as uuidv5 } from "uuid";

import { TelemetryEventType } from "@app/lib/telemetry/telemetry-event-type";

import type { AggregationRange } from "./aggregation-range";

// Removing a type orphans its buffered shards; see "Changing what is aggregated" in this domain's AGENTS.md.
export const AGGREGATED_EVENT_TYPES: readonly TelemetryEventType[] = [
  TelemetryEventType.SecretPulled,
  TelemetryEventType.MachineIdentityLogin,
  TelemetryEventType.IssueCert,
  TelemetryEventType.SignCert,
  TelemetryEventType.PkiSyncExecuted,
  TelemetryEventType.CertificateRequestCreated,
  TelemetryEventType.CmekEncrypt,
  TelemetryEventType.CmekDecrypt,
  TelemetryEventType.AgentVaultSessionLogChunkAccepted,
  TelemetryEventType.AgentVaultMcpToolCalled,
  TelemetryEventType.AgentVaultProxyRequestsBrokered,
  TelemetryEventType.SecretScanningScanCompleted
];

// Each value of these gets its own aggregated event with the property as a plain string, which PostHog can break down
// by. Every other property becomes a histogram ({ "netscaler": 2 }).
const BREAKDOWN_DIMENSIONS: Partial<Record<TelemetryEventType, string[]>> = {
  [TelemetryEventType.PkiSyncExecuted]: ["projectId", "destination"],
  [TelemetryEventType.CertificateRequestCreated]: ["projectId"],
  [TelemetryEventType.IssueCert]: ["projectId", "enrollmentType", "operation"],
  [TelemetryEventType.AgentVaultSessionLogChunkAccepted]: ["storageType"],
  [TelemetryEventType.AgentVaultMcpToolCalled]: ["orgId", "hosting", "clientKey"],
  [TelemetryEventType.AgentVaultProxyRequestsBrokered]: ["orgId"],
  [TelemetryEventType.SecretScanningScanCompleted]: ["type", "scanType"]
};

const EVENT_ID_NAMESPACE = "b8c18b9f-79c8-4c8b-8a88-27c30fc54979";

// An event as it is buffered. Frozen: pods of the previous release write and read the same JSON.
export type TBufferedTelemetryEvent = {
  distinctId: string;
  event: string;
  properties: Record<string, unknown> | null | undefined;
  organizationId?: string;
  organizationName?: string;
};

type THistogram = Record<string, number>;

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && value.constructor === Object;

const histogramLabel = (value: unknown) => (typeof value === "object" ? JSON.stringify(value) : String(value));

// Length-prefixed, so two values can't run together and merge groups.
const keyPart = (value: unknown) => {
  if (value === undefined || value === null) return "-";
  const text = String(value);
  return `${text.length}:${text}`;
};

// Every buffered event of one actor, org and set of breakdown values, folded into the single event that is published.
export class EventAggregate {
  private readonly totals: Record<string, unknown> = {};

  private readonly secretsByChannel: THistogram = {};

  private eventCount = 0;

  private constructor(
    private readonly eventType: TelemetryEventType,
    private readonly groupKey: string,
    private readonly breakdownValues: Record<string, string>,
    readonly distinctId: string,
    readonly organizationId: string | undefined,
    readonly organizationName: string | undefined
  ) {}

  // The aggregate an event folds into.
  static groupKeyOf(eventType: TelemetryEventType, event: TBufferedTelemetryEvent): string {
    return [
      event.distinctId,
      event.organizationId,
      ...(BREAKDOWN_DIMENSIONS[eventType] ?? []).map((dimension) => event.properties?.[dimension])
    ]
      .map(keyPart)
      .join("");
  }

  static startFrom(eventType: TelemetryEventType, event: TBufferedTelemetryEvent): EventAggregate {
    const breakdownValues: Record<string, string> = {};
    for (const dimension of BREAKDOWN_DIMENSIONS[eventType] ?? []) {
      const value = event.properties?.[dimension];
      if (value !== undefined && value !== null) breakdownValues[dimension] = String(value);
    }
    return new EventAggregate(
      eventType,
      EventAggregate.groupKeyOf(eventType, event),
      breakdownValues,
      event.distinctId,
      event.organizationId,
      event.organizationName
    );
  }

  get count(): number {
    return this.eventCount;
  }

  get publishedEventName(): string {
    return `${this.eventType} aggregated`;
  }

  // occurrences: how many identical events these properties stand for.
  fold(properties: TBufferedTelemetryEvent["properties"], occurrences: number): void {
    this.eventCount += occurrences;
    if (!properties) return;

    const breakdownDimensions = BREAKDOWN_DIMENSIONS[this.eventType] ?? [];
    for (const [key, value] of Object.entries(properties)) {
      if (!breakdownDimensions.includes(key)) this.foldProperty(key, value, occurrences);
    }

    if (this.eventType === TelemetryEventType.SecretPulled) {
      const channel = (properties.channel as string | undefined) ?? "unknown";
      this.secretsByChannel[channel] =
        (this.secretsByChannel[channel] ?? 0) + (properties.numberOfSecrets as number) * occurrences;
    }
  }

  toProperties({ instanceId }: { instanceId?: string }): Record<string, unknown> {
    return {
      count: this.eventCount,
      ...this.totals,
      ...(Object.keys(this.secretsByChannel).length ? { numberOfSecretsByChannel: this.secretsByChannel } : {}),
      ...this.breakdownValues,
      ...(this.organizationId ? { orgId: this.organizationId } : {}),
      ...(instanceId ? { instanceId } : {})
    };
  }

  idWithin(range: AggregationRange): string {
    return uuidv5(`${range.publicationKey}|${this.groupKey}`, EVENT_ID_NAMESPACE);
  }

  private foldProperty(key: string, value: unknown, occurrences: number): void {
    if (typeof value === "number") {
      this.totals[key] = ((this.totals[key] as number) || 0) + value * occurrences;
    } else if (Array.isArray(value)) {
      this.countValues(key, value, occurrences);
    } else if (isPlainObject(value)) {
      this.countValues(key, Object.values(value), occurrences);
    } else if (value !== undefined && value !== null) {
      this.countValues(key, [String(value)], occurrences);
    }
  }

  private countValues(key: string, values: unknown[], occurrences: number): void {
    const existing = this.totals[key];
    const histogram = isPlainObject(existing) ? (existing as THistogram) : {};
    for (const value of values) {
      const label = histogramLabel(value);
      histogram[label] = (histogram[label] || 0) + occurrences;
    }
    this.totals[key] = histogram;
  }
}
