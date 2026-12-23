import { z } from "zod";

import { RuleViolationError } from "@app/domains/lib/errors";

import { AlertTriggerType } from "../../models/enums";
import { TResourceAlertProvider } from "../dependencies";
import { AlertProviderRegistry } from "./registry";

const baseProvider = (overrides: Partial<TResourceAlertProvider>): TResourceAlertProvider => ({
  resourceType: "test.resource",
  events: [],
  targetId: (target) => (target as { id: string }).id,
  buildViewUrl: async () => "https://app.infisical.com/x",
  buildPayload: () => ({}) as never,
  assertPermission: async () => undefined,
  assertResourceInScope: async () => undefined,
  ...overrides
});

const scheduled = { key: "test.resource.expiry", triggerType: AlertTriggerType.Scheduled, conditionSchema: z.any() };
const opened = { key: "test.resource.opened", triggerType: AlertTriggerType.Event, conditionSchema: z.any() };

describe("AlertProviderRegistry", () => {
  test("rejects a second provider for the same resource type", () => {
    const registry = new AlertProviderRegistry();
    registry.register(baseProvider({}));

    expect(() => registry.register(baseProvider({}))).toThrow("already registered");
  });

  // Both guards fail boot rather than letting a dispatch silently no-op in prod.
  test("rejects a scheduled event with no findScheduledTargets", () => {
    expect(() => new AlertProviderRegistry().register(baseProvider({ events: [scheduled] }))).toThrow(
      "does not implement findScheduledTargets"
    );
  });

  test("rejects an event-triggered event with no findEventTargets", () => {
    expect(() => new AlertProviderRegistry().register(baseProvider({ events: [opened] }))).toThrow(
      "does not implement findEventTargets"
    );
  });

  test("accepts a provider that implements the method each of its events needs", () => {
    expect(() =>
      new AlertProviderRegistry().register(
        baseProvider({
          events: [scheduled, opened],
          findScheduledTargets: async () => [],
          findEventTargets: async () => []
        })
      )
    ).not.toThrow();
  });

  test("reports only the event-triggered keys, so the event consumer ignores scheduled ones", () => {
    const registry = new AlertProviderRegistry();
    registry.register(
      baseProvider({
        events: [scheduled, opened],
        findScheduledTargets: async () => [],
        findEventTargets: async () => []
      })
    );

    expect([...registry.eventTriggeredKeys()]).toEqual(["test.resource.opened"]);
  });

  test("refuses a provider registered after it is sealed", () => {
    const registry = new AlertProviderRegistry();
    registry.seal();

    expect(() => registry.register(baseProvider({}))).toThrow("after the registry was sealed");
  });

  test("names the resource type and event it has no provider for", () => {
    const registry = new AlertProviderRegistry();
    const provider = baseProvider({ events: [scheduled], findScheduledTargets: async () => [] });
    registry.register(provider);

    expect(() => registry.require("missing.resource")).toThrow(
      new RuleViolationError({ message: "No alert provider is registered for resource type 'missing.resource'" })
    );
    expect(() => registry.requireEvent(provider, "test.resource.other")).toThrow(
      "Event type 'test.resource.other' is not supported by resource type 'test.resource'"
    );
    expect(registry.requireEvent(provider, scheduled.key)).toBe(scheduled);
  });

  test("finds the events another resource's event fires, and the keys that close Slack messages", () => {
    const registry = new AlertProviderRegistry();
    registry.register(baseProvider({ events: [opened], findEventTargets: async () => [] }));
    registry.register(
      baseProvider({
        resourceType: "test.scope",
        events: [
          {
            key: "test.scope.opened",
            triggerType: AlertTriggerType.Event,
            conditionSchema: z.any(),
            sourceEvent: { resourceType: "test.resource", eventKey: opened.key }
          }
        ],
        findEventTargets: async () => [],
        messageResolver: {
          openingEvents: ["test.scope.opened"],
          closingEvents: ["test.scope.closed"],
          resolveTargets: async () => new Map()
        }
      })
    );

    expect(registry.findEventsBySource({ resourceType: "test.resource", eventKey: opened.key })).toEqual([
      { resourceType: "test.scope", eventKey: "test.scope.opened" }
    ]);
    expect([...registry.messageClosingKeys()]).toEqual(["test.scope.closed"]);
  });
});
