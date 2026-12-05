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
