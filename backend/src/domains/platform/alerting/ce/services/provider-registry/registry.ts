import { RuleViolationError } from "@app/domains/lib/errors";

import { AlertTriggerType } from "../../models/enums";
import { TAlertEventDefinition, TAlertEventRef, TResourceAlertProvider } from "../dependencies";

// Products register their providers at boot; alerting.start() seals the registry, after which register throws.
export type TAlertProviderRegistry = {
  // Throws on a duplicate resource type, a Scheduled event without findScheduledTargets, or an Event-triggered event
  // without findEventTargets.
  register(provider: TResourceAlertProvider): void;
  seal(): void;
  get(resourceType: string): TResourceAlertProvider | undefined;
  // Throws RuleViolationError "No alert provider is registered for resource type '<type>'".
  require(resourceType: string): TResourceAlertProvider;
  // Throws RuleViolationError "Event type '<event>' is not supported by resource type '<type>'".
  requireEvent(provider: TResourceAlertProvider, eventType: string): TAlertEventDefinition;
  resourceTypes(): string[];
  eventTriggeredKeys(): Set<string>;
  messageClosingKeys(): Set<string>;
  // The alert events an outbox event fires.
  findEventsBySource(source: TAlertEventRef): TAlertEventRef[];
};

// Products register at boot and alerting.start() seals it, so the key sets the event path reads per emit are built
// once.
export class AlertProviderRegistry implements TAlertProviderRegistry {
  private readonly providers = new Map<string, TResourceAlertProvider>();

  private sealed = false;

  private eventTriggeredKeyCache: Set<string> | undefined;

  private messageClosingKeyCache: Set<string> | undefined;

  register(provider: TResourceAlertProvider): void {
    if (this.sealed) {
      throw new Error(`Alert provider '${provider.resourceType}' registered after the registry was sealed`);
    }
    if (this.providers.has(provider.resourceType)) {
      throw new Error(`Alert provider already registered for resource type '${provider.resourceType}'`);
    }
    for (const event of provider.events) {
      if (event.triggerType === AlertTriggerType.Scheduled && !provider.findScheduledTargets) {
        throw new Error(
          `Alert provider '${provider.resourceType}' declares scheduled event '${event.key}' but does not implement findScheduledTargets`
        );
      }
      if (event.triggerType === AlertTriggerType.Event && !provider.findEventTargets) {
        throw new Error(
          `Alert provider '${provider.resourceType}' declares event-triggered event '${event.key}' but does not implement findEventTargets`
        );
      }
    }
    this.providers.set(provider.resourceType, provider);
    this.eventTriggeredKeyCache = undefined;
    this.messageClosingKeyCache = undefined;
  }

  seal(): void {
    this.sealed = true;
  }

  get(resourceType: string): TResourceAlertProvider | undefined {
    return this.providers.get(resourceType);
  }

  require(resourceType: string): TResourceAlertProvider {
    const provider = this.providers.get(resourceType);
    if (!provider) {
      throw new RuleViolationError({ message: `No alert provider is registered for resource type '${resourceType}'` });
    }
    return provider;
  }

  // eslint-disable-next-line class-methods-use-this
  requireEvent(provider: TResourceAlertProvider, eventType: string): TAlertEventDefinition {
    const event = provider.events.find((candidate) => candidate.key === eventType);
    if (!event) {
      throw new RuleViolationError({
        message: `Event type '${eventType}' is not supported by resource type '${provider.resourceType}'`
      });
    }
    return event;
  }

  resourceTypes(): string[] {
    return [...this.providers.keys()];
  }

  eventTriggeredKeys(): Set<string> {
    this.eventTriggeredKeyCache ??= new Set(
      [...this.providers.values()].flatMap((provider) =>
        provider.events.filter((event) => event.triggerType === AlertTriggerType.Event).map((event) => event.key)
      )
    );
    return this.eventTriggeredKeyCache;
  }

  messageClosingKeys(): Set<string> {
    this.messageClosingKeyCache ??= new Set(
      [...this.providers.values()].flatMap((provider) => provider.messageResolver?.closingEvents ?? [])
    );
    return this.messageClosingKeyCache;
  }

  findEventsBySource(source: TAlertEventRef): TAlertEventRef[] {
    return [...this.providers.values()].flatMap((provider) =>
      provider.events
        .filter(
          (event) =>
            event.triggerType === AlertTriggerType.Event &&
            event.sourceEvent?.resourceType === source.resourceType &&
            event.sourceEvent.eventKey === source.eventKey
        )
        .map((event) => ({ resourceType: provider.resourceType, eventKey: event.key }))
    );
  }
}
