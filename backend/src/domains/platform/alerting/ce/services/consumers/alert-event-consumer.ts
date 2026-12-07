import {
  EventResultStatus,
  runEventsSerially,
  TEvent,
  TEventConsumer,
  TEventConsumerResult
} from "@app/domains/platform/events/ce/module";
import { AlertDispatchOutcome } from "@app/lib/telemetry/metrics";

import { Alert } from "../../models/alert";
import { AlertTriggerType } from "../../models/enums";
import { TAlertDispatchService } from "../alert-dispatch/service";
import { TAlertEventScope, TAlertingMetrics } from "../dependencies";
import { TAlertProviderRegistry } from "../provider-registry/registry";
import { AlertEventPayloadSchema, TAlertEventPayload } from "./alert-event-payload";

// Don't rename: the outbox keys delivery state on it.
export const ALERT_EVENT_CONSUMER = "alert";

type TFindAlerts = (scope: TAlertEventScope) => Promise<Alert[]>;

// Runs the event-triggered alerts an outbox event reaches.
export class AlertEventConsumer implements TEventConsumer<TAlertEventPayload> {
  readonly name = ALERT_EVENT_CONSUMER;

  readonly dataSchema = AlertEventPayloadSchema;

  constructor(
    private readonly registry: Pick<TAlertProviderRegistry, "get" | "eventTriggeredKeys" | "findEventsBySource">,
    private readonly alertDispatchService: Pick<
      TAlertDispatchService,
      "listEnabledAlertsForEvent" | "runAlertForEvent"
    >,
    private readonly metrics: TAlertingMetrics
  ) {}

  subscribesTo(eventType: string): boolean {
    return this.registry.eventTriggeredKeys().has(eventType);
  }

  async handle(events: TEvent[]): Promise<TEventConsumerResult[]> {
    // Events of one batch often share a scope, so each lookup runs once.
    const lookups = new Map<string, Promise<Alert[]>>();
    const findAlerts: TFindAlerts = (scope) => {
      const key = JSON.stringify([
        scope.orgId,
        scope.projectId ?? null,
        scope.resourceType,
        scope.resourceId ?? null,
        scope.eventType
      ]);
      let lookup = lookups.get(key);
      if (!lookup) {
        lookup = this.alertDispatchService.listEnabledAlertsForEvent(scope);
        lookups.set(key, lookup);
      }
      return lookup;
    };
    return runEventsSerially(events, (event) => this.handleEvent(event, findAlerts));
  }

  // subscribesTo only sees the event type, so a valid key on the wrong resourceType slips through. Fail
  // terminally here instead of quietly marking it delivered as "no matching alert".
  private isDeclaredEvent(eventType: string, resourceType: string): boolean {
    return Boolean(
      this.registry
        .get(resourceType)
        ?.events.some((declared) => declared.key === eventType && declared.triggerType === AlertTriggerType.Event)
    );
  }

  private async handleEvent(event: TEvent, findAlerts: TFindAlerts): Promise<TEventConsumerResult> {
    const { id } = event;
    const parsed = AlertEventPayloadSchema.safeParse(event.data);
    if (!parsed.success) {
      return {
        id,
        status: EventResultStatus.Failed,
        error: `Unreadable alert event payload: ${parsed.error.issues.map((issue) => issue.message).join(", ")}`
      };
    }
    const { orgId, projectId, resourceType, resourceId, targetIds } = parsed.data;

    if (!this.isDeclaredEvent(event.type, resourceType)) {
      return {
        id,
        status: EventResultStatus.Failed,
        error: `No alert provider for resource type '${resourceType}' declares '${event.type}' as an event-triggered alert`
      };
    }

    const scopes: TAlertEventScope[] = [
      { orgId, projectId, resourceType, resourceId, eventType: event.type },
      ...this.registry.findEventsBySource({ resourceType, eventKey: event.type }).map((sourced) => ({
        orgId,
        projectId,
        resourceType: sourced.resourceType,
        resourceId: null,
        eventType: sourced.eventKey
      }))
    ];
    const alerts = (await Promise.all(scopes.map(findAlerts))).flat();

    if (alerts.length === 0) {
      this.metrics.recordDispatchOutcome({ resourceType, outcome: AlertDispatchOutcome.NoMatchingAlert });
      return { id, status: EventResultStatus.Delivered };
    }

    const errors: string[] = [];
    for (const alert of alerts) {
      // eslint-disable-next-line no-await-in-loop -- bounds DB connection use; a retry skips channels already delivered for this event
      const outcome = await this.alertDispatchService.runAlertForEvent(alert, {
        eventId: id,
        eventType: alert.eventType,
        occurredAt: new Date(event.time),
        targetIds,
        payload: (event.data ?? {}) as Record<string, unknown>
      });
      this.metrics.recordDispatchOutcome({ resourceType: alert.resourceType, outcome });
      if (outcome === AlertDispatchOutcome.DeliveryFailed || outcome === AlertDispatchOutcome.DeliveryPartial) {
        errors.push(`alert ${alert.id}: ${outcome}`);
      }
    }

    if (errors.length > 0) return { id, status: EventResultStatus.Retry, error: errors.join("; ") };
    return { id, status: EventResultStatus.Delivered };
  }
}
