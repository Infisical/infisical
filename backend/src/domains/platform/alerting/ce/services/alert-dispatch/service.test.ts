import { randomUUID } from "node:crypto";

import { afterEach, describe, expect, test, vi } from "vitest";
import { z } from "zod";

import { ReadFrom } from "@app/domains/lib/data-access";
import { FakeEventEmitterService } from "@app/domains/platform/events/ce/testing/fake-event-emitter-service";
import { FakeProjectsService } from "@app/domains/platform/projects/ce/testing/fake-projects-service";
import { AlertDispatchOutcome } from "@app/lib/telemetry/metrics";

import { Alert } from "../../models/alert";
import { AlertChannel } from "../../models/alert-channel";
import { AlertHistoryEntry } from "../../models/alert-history-entry";
import { ChannelRecipients, TChannelRecipientRecord } from "../../models/channel-recipients";
import {
  ALERT_HISTORY_RETENTION_DAYS,
  AlertChannelType,
  AlertPrincipalType,
  AlertRunStatus,
  AlertTriggerType
} from "../../models/enums";
import { alert as alertFixture } from "../../testing/alert-fixture";
import { FakeAlertChannelCiphers } from "../../testing/fake-alert-channel-ciphers";
import { InMemoryAlertingStores } from "../../testing/in-memory-alerting-stores";
import {
  TAlertApprovers,
  TAlertChannelSender,
  TAlertChannelSenders,
  TAlertContext,
  TAlertMessageResolver,
  TAlertPayload,
  TAlertDeliveryFailure,
  TAlertRecipient,
  TChannelSendInput,
  TChannelSendResult,
  TResourceAlertProvider
} from "../dependencies";
import { AlertMessageUpdateFailedEventV1 } from "../helpers/alert-events";
import { AlertProviderRegistry } from "../provider-registry/registry";
import { AlertDispatchService, TAlertEventInput } from "./service";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}));

type TTarget = { id: string };

const ORG_ID = randomUUID();
const RESOURCE_TYPE = "test.resource";
const OTHER_RESOURCE_TYPE = "test.other";
const SCHEDULED_EVENT = "test.resource.expiration";
const OPENED_EVENT = "test.resource.opened";
const SLACK_WEBHOOK = { webhookUrl: "https://hooks.slack.com/services/T/B/x" };
const PAGERDUTY_CAP = 10;

const targetsOf = (count: number): TTarget[] => Array.from({ length: count }, (_, i) => ({ id: `t${i}` }));

type TSend = TChannelSendInput & { channelType: AlertChannelType };

type THarnessOptions = {
  targets: TTarget[];
  recipients?: TAlertRecipient[];
  sendsAlertDescription?: boolean;
  messageResolver?: TAlertMessageResolver;
  resolutionErrors?: string[];
  failMessageResolution?: boolean;
  failEmit?: boolean;
  send?: (input: TSend) => TChannelSendResult | Promise<TChannelSendResult>;
  deletingProjectIds?: string[];
  scanError?: Error;
  now?: Date;
  approvers?: TAlertApprovers;
  allowsOneEmailToAllRecipients?: boolean;
  recordsDeliveryFailures?: boolean;
};

type TChannelSpec = {
  type?: AlertChannelType;
  enabled?: boolean;
  config?: Record<string, unknown>;
  createdAt?: Date;
  recipients?: TChannelRecipientRecord[];
};

const buildHarness = (opts: THarnessOptions) => {
  const stores = new InMemoryAlertingStores();
  const ciphers = new FakeAlertChannelCiphers();
  const registry = new AlertProviderRegistry();

  const scheduledCalls: { asOf: Date; alreadyAlerted?: { channelIds: string[] } }[] = [];
  const eventPayloads: Record<string, unknown>[] = [];
  const approverLookups: { eventType: string; targets: TTarget[] }[] = [];
  const resolveScopes: { approvers?: TAlertApprovers }[] = [];
  const deliveryFailures: TAlertDeliveryFailure[] = [];

  const provider: TResourceAlertProvider<TTarget> = {
    resourceType: RESOURCE_TYPE,
    sendsAlertDescription: opts.sendsAlertDescription,
    allowsOneEmailToAllRecipients: opts.allowsOneEmailToAllRecipients,
    recordDeliveryFailure: opts.recordsDeliveryFailures
      ? async (failure) => {
          deliveryFailures.push(failure);
        }
      : undefined,
    messageResolver: opts.messageResolver,
    events: [
      { key: SCHEDULED_EVENT, triggerType: AlertTriggerType.Scheduled, conditionSchema: z.any() },
      { key: OPENED_EVENT, triggerType: AlertTriggerType.Event, conditionSchema: z.any() }
    ],
    findScheduledTargets: async (input) => {
      scheduledCalls.push(input);
      if (opts.scanError) throw opts.scanError;
      return opts.targets;
    },
    // Like a real provider, a target deleted between emit and delivery just drops out.
    findEventTargets: async ({ targetIds, payload }) => {
      eventPayloads.push(payload);
      return opts.targets.filter((target) => targetIds.includes(target.id));
    },
    ...(opts.approvers && {
      findApprovers: async (input: { eventType: string; targets: TTarget[] }) => {
        approverLookups.push(input);
        return opts.approvers as TAlertApprovers;
      }
    }),
    assertPermission: async () => undefined,
    assertResourceInScope: async () => undefined,
    targetId: (target) => target.id,
    buildViewUrl: async () => "https://app.infisical.com/x",
    buildPayload: (alert: TAlertContext, matched: TTarget[], viewUrl: string): TAlertPayload => ({
      alert: { id: alert.id, name: alert.name, orgId: alert.orgId, resourceType: RESOURCE_TYPE, viewUrl },
      eventKey: SCHEDULED_EVENT,
      eventLabel: "Expiration",
      webhookType: "com.infisical.test.resource.expiration",
      resourceKind: "Test Resource",
      resourceOwnerKind: "Test Owner",
      severity: "warning",
      summary: `${matched.length} expiring`,
      items: matched.map((target) => ({ id: target.id, title: target.id }))
    })
  };
  registry.register(provider as TResourceAlertProvider);
  registry.register({
    ...provider,
    resourceType: OTHER_RESOURCE_TYPE,
    messageResolver: undefined
  } as TResourceAlertProvider);

  const sends: TSend[] = [];
  let inFlight = 0;
  let peakInFlight = 0;
  const defaultRecipients = opts.recipients ?? [{ userId: "u1", email: "user@example.com", firstName: "U" }];

  const senderOf = (channelType: AlertChannelType): TAlertChannelSender => ({
    channelType,
    directed: channelType === AlertChannelType.Email,
    secretFields: [],
    configSchema: z.any(),
    maxTargetsPerRun: channelType === AlertChannelType.PagerDuty ? PAGERDUTY_CAP : undefined,
    send: async (input) => {
      inFlight += 1;
      peakInFlight = Math.max(peakInFlight, inFlight);
      try {
        await new Promise((resolve) => {
          setTimeout(resolve, 2);
        });
        const record = { ...input, channelType };
        sends.push(record);
        return opts.send ? await opts.send(record) : { success: true };
      } finally {
        inFlight -= 1;
      }
    }
  });
  const senders = Object.fromEntries(
    Object.values(AlertChannelType).map((channelType) => [channelType, senderOf(channelType)])
  ) as unknown as TAlertChannelSenders;

  const resolutionCalls: Record<string, unknown>[] = [];
  const metrics: { resourceType: string; outcome: AlertDispatchOutcome }[] = [];
  const enqueued: { alertIds: string[]; scheduledAt: string }[] = [];
  const projectLookups: { ids: string[]; options: unknown }[] = [];
  const projectsService = new FakeProjectsService();
  const eventEmitterService = new FakeEventEmitterService();
  const deleting = new Set(opts.deletingProjectIds ?? []);
  projectsService.listLiveProjectIds = async (ids, options) => {
    projectLookups.push({ ids, options });
    return new Set(ids.filter((id) => !deleting.has(id)));
  };
  eventEmitterService.emit = async (events) => {
    if (opts.failEmit) throw new Error("outbox down");
    eventEmitterService.emitted.push(...events);
  };

  const service = new AlertDispatchService(
    stores.transactionRunner,
    stores.alertStore,
    stores.alertChannelStore,
    stores.alertHistoryStore,
    stores.alertSlackMessageStore,
    registry,
    senders,
    ciphers,
    {
      resolveMany: async (recipientsByChannel, scope) => {
        resolveScopes.push({ approvers: scope.approvers });
        return new Map([...recipientsByChannel.keys()].map((channelId) => [channelId, defaultRecipients]));
      }
    },
    {
      resolveMessages: async (input) => {
        resolutionCalls.push(input);
        if (opts.failMessageResolution) throw new Error("slack down");
        return opts.resolutionErrors ?? [];
      }
    },
    projectsService,
    eventEmitterService,
    {
      enqueue: async (alertIds, scheduledAt) => {
        enqueued.push({ alertIds, scheduledAt });
      }
    },
    { recordDispatchOutcome: (input) => metrics.push(input) },
    opts.now ? () => opts.now as Date : undefined
  );

  const makeChannel = ({ type = AlertChannelType.Email, enabled = true, config = {}, recipients }: TChannelSpec) =>
    AlertChannel.create({
      orgId: ORG_ID,
      projectId: null,
      name: `channel-${randomUUID().slice(0, 8)}`,
      channelType: type,
      encryptedConfig: FakeAlertChannelCiphers.encode(config),
      workflowIntegrationId: null,
      enabled,
      createdByActorId: randomUUID(),
      createdByActorType: "user",
      recipients: ChannelRecipients.restore(
        recipients ??
          (type === AlertChannelType.Email
            ? [{ principalType: AlertPrincipalType.User, principalId: randomUUID() }]
            : [])
      )
    });

  const seed = async (
    channelSpecs: TChannelSpec[],
    alertInput: Partial<Parameters<typeof alertFixture>[0]> = {}
  ): Promise<{ alert: Alert; channels: AlertChannel[] }> => {
    const alert = await stores.alertStore.create(
      alertFixture({
        orgId: ORG_ID,
        channelIds: [randomUUID()],
        resourceType: RESOURCE_TYPE,
        resourceId: null,
        eventType: SCHEDULED_EVENT,
        triggerType: AlertTriggerType.Scheduled,
        ...alertInput
      })
    );
    const channels: AlertChannel[] = [];
    for (const spec of channelSpecs) {
      // eslint-disable-next-line no-await-in-loop
      const created = await stores.alertChannelStore.create(makeChannel(spec), alert.id);
      if (spec.createdAt) {
        const stored = stores.state.channels.get(created.id)!;
        stores.state.channels.set(created.id, { ...stored, createdAt: spec.createdAt });
      }
      channels.push(created);
    }
    return { alert, channels };
  };

  const seedHistory = (alertId: string, deliveries: { targetId: string; channelId: string }[], eventId?: string) =>
    stores.alertHistoryStore.create(
      AlertHistoryEntry.create({
        alertId,
        eventId,
        status: AlertRunStatus.Success,
        deliveries: deliveries.map((delivery) => ({
          ...delivery,
          channelType: AlertChannelType.Email,
          status: AlertRunStatus.Success
        }))
      })
    );

  const deliveriesOf = (alertId: string) => stores.alertHistoryStore.runs(alertId).flatMap((e) => e.deliveries);

  return {
    stores,
    ciphers,
    registry,
    service,
    seed,
    seedHistory,
    deliveriesOf,
    sends,
    scheduledCalls,
    eventPayloads,
    approverLookups,
    resolveScopes,
    resolutionCalls,
    emitted: eventEmitterService.emitted,
    metrics,
    enqueued,
    projectLookups,
    sendsOf: (channelId: string) => sends.filter((send) => send.channel.id === channelId),
    peakInFlight: () => peakInFlight,
    deliveryFailures
  };
};

const EVENT_ALERT = { eventType: OPENED_EVENT, triggerType: AlertTriggerType.Event };

const eventInput = (overrides: Partial<TAlertEventInput> = {}): TAlertEventInput => ({
  eventId: "7",
  eventType: OPENED_EVENT,
  occurredAt: new Date(Date.now() + 1000),
  targetIds: ["t1"],
  payload: { targetIds: ["t1"], note: "x" },
  ...overrides
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("AlertDispatchService.runAlert", () => {
  test("dispatches email to resolved recipients and records a delivery per (target, channel)", async () => {
    const h = buildHarness({ targets: targetsOf(2).map((_, i) => ({ id: `t${i + 1}` })) });
    const { alert, channels } = await h.seed([{}]);

    const outcome = await h.service.runAlert(alert, { asOf: new Date() });

    expect(outcome).toBe(AlertDispatchOutcome.DeliverySuccess);
    expect(h.sends).toHaveLength(1);
    expect(h.sends[0].recipients?.map((recipient) => recipient.email)).toEqual(["user@example.com"]);
    const [entry, ...rest] = h.stores.alertHistoryStore.runs(alert.id);
    expect(rest).toHaveLength(0);
    expect(entry.status).toBe(AlertRunStatus.Success);
    expect(entry.deliveries).toEqual([
      { targetId: "t1", channelId: channels[0].id, channelType: "email", status: AlertRunStatus.Success },
      { targetId: "t2", channelId: channels[0].id, channelType: "email", status: AlertRunStatus.Success }
    ]);
  });

  test("records PagerDuty status per target so one failed event does not mark the rest failed", async () => {
    const h = buildHarness({
      targets: [{ id: "t1" }, { id: "t2" }, { id: "t3" }],
      send: () => ({
        success: false,
        error: "pagerduty rejected event",
        targetResults: [
          { targetId: "t1", success: true },
          { targetId: "t2", success: false, error: "pagerduty rejected event" },
          { targetId: "t3", success: true }
        ]
      })
    });
    const { alert } = await h.seed([{ type: AlertChannelType.PagerDuty }]);

    await h.service.runAlert(alert, { asOf: new Date() });

    const byTarget = Object.fromEntries(h.deliveriesOf(alert.id).map((d) => [d.targetId, d.status]));
    expect(byTarget).toEqual({
      t1: AlertRunStatus.Success,
      t2: AlertRunStatus.Failed,
      t3: AlertRunStatus.Success
    });
  });

  test("dedups a target already delivered on the same channel within the window", async () => {
    const h = buildHarness({ targets: [{ id: "t1" }, { id: "t2" }] });
    const { alert, channels } = await h.seed([{}]);
    await h.seedHistory(alert.id, [{ targetId: "t1", channelId: channels[0].id }]);

    await h.service.runAlert(alert, { asOf: new Date() });

    const runs = h.stores.alertHistoryStore.runs(alert.id);
    expect(runs).toHaveLength(2);
    expect(runs[1].deliveries.map((d) => d.targetId)).toEqual(["t2"]);
  });

  test("re-fires a target on a channel that has not delivered it, even if another channel has", async () => {
    const h = buildHarness({ targets: [{ id: "t1" }] });
    const { alert, channels } = await h.seed([{}, {}]);
    await h.seedHistory(alert.id, [{ targetId: "t1", channelId: channels[0].id }]);

    await h.service.runAlert(alert, { asOf: new Date() });

    expect(h.sends).toHaveLength(1);
    expect(h.sends[0].channel.id).toBe(channels[1].id);
    const runs = h.stores.alertHistoryStore.runs(alert.id);
    expect(runs[1].deliveries).toEqual([
      { targetId: "t1", channelId: channels[1].id, channelType: "email", status: AlertRunStatus.Success }
    ]);
  });

  test("does not dedup against a delivery older than the window", async () => {
    const h = buildHarness({ targets: [{ id: "t1" }] });
    const { alert, channels } = await h.seed([{}]);
    await h.seedHistory(alert.id, [{ targetId: "t1", channelId: channels[0].id }]);
    const [entryId] = h.stores.alertHistoryStore.entryIds(alert.id);
    h.stores.alertHistoryStore.backdate(entryId, new Date(Date.now() - 48 * 60 * 60 * 1000));

    const outcome = await h.service.runAlert(alert, { asOf: new Date() });

    expect(outcome).toBe(AlertDispatchOutcome.DeliverySuccess);
    expect(h.sends).toHaveLength(1);
  });

  test("records FAILED deliveries when a channel fails so they are re-tried next run", async () => {
    const h = buildHarness({ targets: [{ id: "t1" }], send: () => ({ success: false, error: "smtp down" }) });
    const { alert, channels } = await h.seed([{}]);

    const outcome = await h.service.runAlert(alert, { asOf: new Date() });

    expect(outcome).toBe(AlertDispatchOutcome.DeliveryFailed);
    const [entry] = h.stores.alertHistoryStore.runs(alert.id);
    expect(entry.status).toBe(AlertRunStatus.Failed);
    expect(entry.deliveries).toEqual([
      { targetId: "t1", channelId: channels[0].id, channelType: "email", status: AlertRunStatus.Failed }
    ]);
    expect(
      await h.stores.alertHistoryStore.listRecentlyAlertedTargets({
        alertId: alert.id,
        targetIds: ["t1"],
        since: new Date(0)
      })
    ).toEqual([]);
  });

  test("treats a sender that throws as a failed channel", async () => {
    const h = buildHarness({
      targets: [{ id: "t1" }],
      send: () => {
        throw new Error("socket hang up");
      }
    });
    const { alert } = await h.seed([{ type: AlertChannelType.Webhook }]);

    const outcome = await h.service.runAlert(alert, { asOf: new Date() });

    expect(outcome).toBe(AlertDispatchOutcome.DeliveryFailed);
    expect(h.deliveriesOf(alert.id).map((d) => d.status)).toEqual([AlertRunStatus.Failed]);
  });

  test("records a channel whose config cannot be decrypted as failed without sending", async () => {
    const h = buildHarness({ targets: [{ id: "t1" }] });
    const { alert, channels } = await h.seed([{ type: AlertChannelType.Slack }]);
    h.stores.state.channels.set(channels[0].id, {
      ...h.stores.state.channels.get(channels[0].id)!,
      encryptedConfig: Buffer.from("not json")
    });

    const outcome = await h.service.runAlert(alert, { asOf: new Date() });

    expect(outcome).toBe(AlertDispatchOutcome.DeliveryFailed);
    expect(h.sends).toHaveLength(0);
    expect(h.deliveriesOf(alert.id)).toEqual([
      { targetId: "t1", channelId: channels[0].id, channelType: "slack", status: AlertRunStatus.Failed }
    ]);
  });

  test("records a channel type this pod has no sender for as failed", async () => {
    const h = buildHarness({ targets: [{ id: "t1" }] });
    const { alert, channels } = await h.seed([{ type: AlertChannelType.Slack }]);
    h.stores.state.channels.set(channels[0].id, {
      ...h.stores.state.channels.get(channels[0].id)!,
      channelType: "carrier-pigeon" as AlertChannelType
    });

    const outcome = await h.service.runAlert(alert, { asOf: new Date() });

    expect(outcome).toBe(AlertDispatchOutcome.DeliveryFailed);
    expect(h.sends).toHaveLength(0);
  });

  test("reports a partial run distinctly so one broken channel is not masked by a healthy one", async () => {
    const h = buildHarness({
      targets: [{ id: "t1" }],
      send: ({ channelType }) =>
        channelType === AlertChannelType.Email ? { success: false, error: "smtp down" } : { success: true }
    });
    const { alert, channels } = await h.seed([{}, { type: AlertChannelType.Slack, config: SLACK_WEBHOOK }]);

    const outcome = await h.service.runAlert(alert, { asOf: new Date() });

    expect(outcome).toBe(AlertDispatchOutcome.DeliveryPartial);
    const [entry] = h.stores.alertHistoryStore.runs(alert.id);
    expect(entry.status).toBe(AlertRunStatus.Partial);
    expect(entry.deliveries).toEqual([
      { targetId: "t1", channelId: channels[0].id, channelType: "email", status: AlertRunStatus.Failed },
      { targetId: "t1", channelId: channels[1].id, channelType: "slack", status: AlertRunStatus.Success }
    ]);
  });

  test("shows a run as partial without retrying when a channel reached only some of its destinations", async () => {
    const h = buildHarness({
      targets: [{ id: "t1" }],
      send: () => ({ success: true, error: "#security is archived." })
    });
    const { alert } = await h.seed([{ type: AlertChannelType.SlackApp }]);

    const outcome = await h.service.runAlert(alert, { asOf: new Date() });

    expect(outcome).toBe(AlertDispatchOutcome.DeliverySuccess);
    const [entry] = h.stores.alertHistoryStore.runs(alert.id);
    expect(entry.status).toBe(AlertRunStatus.Partial);
    expect(entry.deliveries.map((d) => d.status)).toEqual([AlertRunStatus.Success]);
  });

  test("marks a directed channel SUCCESS when at least one recipient delivers, so healthy recipients are not re-spammed", async () => {
    const h = buildHarness({
      targets: [{ id: "t1" }],
      recipients: [
        { userId: "u1", email: "good@example.com" },
        { userId: "u2", email: "dead@example.com" }
      ],
      send: ({ recipients }) =>
        recipients?.[0]?.email === "dead@example.com"
          ? { success: false, error: "mailbox unavailable" }
          : { success: true }
    });
    const { alert, channels } = await h.seed([{}]);

    const outcome = await h.service.runAlert(alert, { asOf: new Date() });

    expect(outcome).toBe(AlertDispatchOutcome.DeliverySuccess);
    expect(h.sends.map((send) => send.recipients?.[0]?.email).sort()).toEqual(["dead@example.com", "good@example.com"]);
    const [entry] = h.stores.alertHistoryStore.runs(alert.id);
    expect(entry.deliveries).toEqual([
      { targetId: "t1", channelId: channels[0].id, channelType: "email", status: AlertRunStatus.Success }
    ]);
  });

  test("fails a directed channel when every recipient fails", async () => {
    const h = buildHarness({
      targets: [{ id: "t1" }],
      recipients: [
        { userId: "u1", email: "a@example.com" },
        { userId: "u2", email: "b@example.com" }
      ],
      send: () => ({ success: false, error: "mailbox unavailable" })
    });
    const { alert } = await h.seed([{}]);

    const outcome = await h.service.runAlert(alert, { asOf: new Date() });

    expect(outcome).toBe(AlertDispatchOutcome.DeliveryFailed);
    expect(h.stores.alertHistoryStore.runs(alert.id)[0].status).toBe(AlertRunStatus.Failed);
  });

  test("skips a directed channel with no resolved recipients rather than dispatching to undefined or failing the run", async () => {
    const h = buildHarness({ targets: [{ id: "t1" }], recipients: [] });
    const { alert } = await h.seed([{}]);

    const outcome = await h.service.runAlert(alert, { asOf: new Date() });

    expect(outcome).toBe(AlertDispatchOutcome.NoRecipients);
    expect(h.sends).toHaveLength(0);
    expect(h.stores.alertHistoryStore.runs(alert.id)).toHaveLength(0);
  });

  test("dispatches the reachable channels when only some are directed-but-empty", async () => {
    const h = buildHarness({ targets: [{ id: "t1" }], recipients: [] });
    const { alert, channels } = await h.seed([{}, { type: AlertChannelType.Slack, config: SLACK_WEBHOOK }]);

    const outcome = await h.service.runAlert(alert, { asOf: new Date() });

    expect(outcome).toBe(AlertDispatchOutcome.DeliverySuccess);
    expect(h.deliveriesOf(alert.id)).toEqual([
      { targetId: "t1", channelId: channels[1].id, channelType: "slack", status: AlertRunStatus.Success }
    ]);
  });

  test("caps a per-target channel (PagerDuty) at maxTargetsPerRun and defers the rest instead of marking them delivered", async () => {
    const h = buildHarness({ targets: targetsOf(15) });
    const { alert } = await h.seed([{ type: AlertChannelType.PagerDuty }]);

    await h.service.runAlert(alert, { asOf: new Date() });

    const deliveries = h.deliveriesOf(alert.id);
    expect(deliveries.map((d) => d.targetId)).toEqual(targetsOf(PAGERDUTY_CAP).map((t) => t.id));
    expect(deliveries.every((d) => d.status === AlertRunStatus.Success)).toBe(true);
    expect((h.sends[0].payload.items ?? []).map((item) => item.id)).toEqual(targetsOf(PAGERDUTY_CAP).map((t) => t.id));
  });

  test("pages the deferred targets on a later run once the first batch is deduped", async () => {
    const h = buildHarness({ targets: targetsOf(15) });
    const { alert, channels } = await h.seed([{ type: AlertChannelType.PagerDuty }]);

    await h.service.runAlert(alert, { asOf: new Date() });
    expect(h.deliveriesOf(alert.id)).toHaveLength(PAGERDUTY_CAP);
    await h.service.runAlert(alert, { asOf: new Date() });

    const runs = h.stores.alertHistoryStore.runs(alert.id);
    expect(runs).toHaveLength(2);
    expect(runs[1].deliveries.map((d) => d.targetId)).toEqual(["t10", "t11", "t12", "t13", "t14"]);
    expect(runs[1].deliveries.every((d) => d.channelId === channels[0].id)).toBe(true);
  });

  test("skips entirely when every channel already delivered every target", async () => {
    const h = buildHarness({ targets: [{ id: "t1" }] });
    const { alert, channels } = await h.seed([{}]);
    await h.seedHistory(alert.id, [{ targetId: "t1", channelId: channels[0].id }]);

    const outcome = await h.service.runAlert(alert, { asOf: new Date() });

    expect(outcome).toBe(AlertDispatchOutcome.AllDeduped);
    expect(h.sends).toHaveLength(0);
    expect(h.stores.alertHistoryStore.runs(alert.id)).toHaveLength(1);
  });

  test("bounds concurrent deliveries across the whole run with one shared limiter, not per channel", async () => {
    const recipients = Array.from({ length: 20 }, (_, i) => ({ userId: `u${i}`, email: `u${i}@example.com` }));
    const h = buildHarness({ targets: [{ id: "t1" }], recipients });
    const { alert } = await h.seed(Array.from({ length: 5 }, () => ({})));

    await h.service.runAlert(alert, { asOf: new Date() });

    expect(h.sends).toHaveLength(100);
    expect(h.peakInFlight()).toBeLessThanOrEqual(10);
    expect(h.peakInFlight()).toBeGreaterThan(1);
  });

  test("writes no history and skips the resource scan when there are no enabled channels", async () => {
    const h = buildHarness({ targets: [{ id: "t1" }] });
    const { alert } = await h.seed([{ enabled: false }]);

    const outcome = await h.service.runAlert(alert, { asOf: new Date() });

    expect(outcome).toBe(AlertDispatchOutcome.NoChannels);
    expect(h.stores.alertHistoryStore.runs(alert.id)).toHaveLength(0);
    expect(h.scheduledCalls).toHaveLength(0);
  });

  test("reports no due targets when nothing matches the condition", async () => {
    const h = buildHarness({ targets: [] });
    const { alert } = await h.seed([{}]);

    const outcome = await h.service.runAlert(alert, { asOf: new Date() });

    expect(outcome).toBe(AlertDispatchOutcome.NoDueTargets);
    expect(h.stores.alertHistoryStore.runs(alert.id)).toHaveLength(0);
  });

  test("reports NoProvider for a resource type nothing registered", async () => {
    const h = buildHarness({ targets: [{ id: "t1" }] });
    const { alert } = await h.seed([{}], { resourceType: "unregistered.type" });

    expect(await h.service.runAlert(alert, { asOf: new Date() })).toBe(AlertDispatchOutcome.NoProvider);
  });

  test("hands the provider the run's time and every enabled channel to dedup against", async () => {
    const h = buildHarness({ targets: [{ id: "t1" }] });
    const { alert, channels } = await h.seed([{}, { enabled: false }, { type: AlertChannelType.Slack }]);
    const asOf = new Date("2026-12-01T00:00:00.000Z");

    await h.service.runAlert(alert, { asOf });

    expect(h.scheduledCalls).toHaveLength(1);
    expect(h.scheduledCalls[0].asOf).toEqual(asOf);
    expect(h.scheduledCalls[0].alreadyAlerted?.channelIds).toEqual([channels[0].id, channels[2].id]);
  });

  test("reads the channels from the primary on a scheduled run, so a run sees the latest recipients", async () => {
    const h = buildHarness({ targets: [{ id: "t1" }] });
    const { alert } = await h.seed([{}]);
    const spy = vi.spyOn(h.stores.alertChannelStore, "listByAlertId");

    await h.service.runAlert(alert, { asOf: new Date() });

    expect(spy).toHaveBeenCalledWith(alert.id, { readFrom: ReadFrom.Primary });
  });

  test("leaves the event id off history for scheduled runs", async () => {
    const h = buildHarness({ targets: [{ id: "t1" }] });
    const { alert } = await h.seed([{}]);

    await h.service.runAlert(alert, { asOf: new Date() });

    expect(h.stores.alertHistoryStore.runs(alert.id)[0].eventId).toBeNull();
  });
});

describe("AlertDispatchService one email to all recipients", () => {
  const GROUPED = { sendOneEmailToAllRecipients: true };

  test("sends one message to every recipient when the channel is grouped", async () => {
    const h = buildHarness({
      targets: [{ id: "t1" }],
      allowsOneEmailToAllRecipients: true,
      recipients: [{ userId: "u1", email: "a@example.com" }, { email: "b@example.com" }]
    });
    const { alert } = await h.seed([{ config: GROUPED }]);

    const outcome = await h.service.runAlert(alert, { asOf: new Date() });

    expect(outcome).toBe(AlertDispatchOutcome.DeliverySuccess);
    expect(h.sends).toHaveLength(1);
    expect(h.sends[0].recipients?.map((recipient) => recipient.email)).toEqual(["a@example.com", "b@example.com"]);
  });

  test("splits a grouped channel's recipients into messages of at most 50", async () => {
    const addresses = Array.from({ length: 51 }, (_, index) => `user${index}@example.com`);
    const h = buildHarness({
      targets: [{ id: "t1" }],
      allowsOneEmailToAllRecipients: true,
      recipients: addresses.map((email) => ({ email }))
    });
    const { alert } = await h.seed([{ config: GROUPED }]);

    await h.service.runAlert(alert, { asOf: new Date() });

    expect(h.sends.map((send) => send.recipients?.length)).toEqual([50, 1]);
    expect(h.sends.flatMap((send) => send.recipients?.map((recipient) => recipient.email))).toEqual(addresses);
  });

  test("lists at most 100 refused addresses across all channels of one run", async () => {
    const addresses = Array.from({ length: 20 }, (_, index) => `user${index}@example.com`);
    const h = buildHarness({
      targets: [{ id: "t1" }],
      allowsOneEmailToAllRecipients: true,
      recordsDeliveryFailures: true,
      recipients: addresses.map((email) => ({ email })),
      send: (input) => ({
        success: true,
        rejectedRecipients: input.recipients?.slice(1).map((recipient) => recipient.email)
      })
    });
    const { alert } = await h.seed(Array.from({ length: 6 }, () => ({ config: GROUPED })));

    await h.service.runAlert(alert, { asOf: new Date() });

    const { channels } = h.deliveryFailures[0];
    expect(channels.map((channel) => channel.refusedRecipients?.length)).toEqual([19, 19, 19, 19, 19, 5]);
    expect(channels.map((channel) => channel.refusedRecipientCount)).toEqual([19, 19, 19, 19, 19, 19]);
  });

  test("redacts a quoted address from the reported error", async () => {
    const h = buildHarness({
      targets: [{ id: "t1" }],
      recordsDeliveryFailures: true,
      recipients: [{ email: "external@example.com" }],
      send: () => ({ success: false, error: '550 <"alice smith"@example.com> mailbox unavailable' })
    });
    const { alert } = await h.seed([{}]);

    await h.service.runAlert(alert, { asOf: new Date() });

    expect(h.deliveryFailures[0].channels[0].error).toBe("550 <[address]> mailbox unavailable");
  });

  test("redacts a quoted address containing an escaped quote from the reported error", async () => {
    const h = buildHarness({
      targets: [{ id: "t1" }],
      recordsDeliveryFailures: true,
      recipients: [{ email: "external@example.com" }],
      send: () => ({ success: false, error: '550 <"john\\" alias"@example.com> mailbox unavailable' })
    });
    const { alert } = await h.seed([{}]);

    await h.service.runAlert(alert, { asOf: new Date() });

    expect(h.deliveryFailures[0].channels[0].error).toBe("550 <[address]> mailbox unavailable");
  });

  test("never reports part of an address cut off by the length limit", async () => {
    const filler = Array.from({ length: 20 }, (_, index) => `<recipient-with-a-long-name-${index}@example.com>`).join(
      " "
    );
    const error = `550 ${filler} ${"x".repeat(1000 - filler.length - 11)} john.smith@example.com tail`;
    const h = buildHarness({
      targets: [{ id: "t1" }],
      recordsDeliveryFailures: true,
      recipients: [{ email: "external@example.com" }],
      send: () => ({ success: false, error })
    });
    const { alert } = await h.seed([{}]);

    await h.service.runAlert(alert, { asOf: new Date() });

    expect(h.deliveryFailures[0].channels[0].error).not.toMatch(/john|smith/);
  });

  test("never reports part of a quoted address cut off by the length limit", async () => {
    const filler = Array.from({ length: 20 }, (_, index) => `<recipient-with-a-long-name-${index}@example.com>`).join(
      " "
    );
    const error = `550 ${filler} ${"x".repeat(1000 - filler.length - 13)} <"john smith"@example.com> tail`;
    const h = buildHarness({
      targets: [{ id: "t1" }],
      recordsDeliveryFailures: true,
      recipients: [{ email: "external@example.com" }],
      send: () => ({ success: false, error })
    });
    const { alert } = await h.seed([{}]);

    await h.service.runAlert(alert, { asOf: new Date() });

    expect(h.deliveryFailures[0].channels[0].error).not.toMatch(/john|smith/);
  });

  test("never reports a complete quoted address in an error that is cut by the length limit", async () => {
    const error = `550 <"john smith"@example.com> rejected ${"x ".repeat(600)}`;
    const h = buildHarness({
      targets: [{ id: "t1" }],
      recordsDeliveryFailures: true,
      recipients: [{ email: "external@example.com" }],
      send: () => ({ success: false, error })
    });
    const { alert } = await h.seed([{}]);

    await h.service.runAlert(alert, { asOf: new Date() });

    expect(h.deliveryFailures[0].channels[0].error).not.toMatch(/john|smith/);
  });

  test("never reports part of a quoted address cut right after a backslash", async () => {
    const filler = Array.from({ length: 20 }, (_, index) => `<recipient-with-a-long-name-${index}@example.com>`).join(
      " "
    );
    const prefix = `550 ${filler} `;
    const error = `${prefix}${"x".repeat(1000 - prefix.length - 14)} <"john smith\\${"\\ tail more text".repeat(5)}`;
    const h = buildHarness({
      targets: [{ id: "t1" }],
      recordsDeliveryFailures: true,
      recipients: [{ email: "external@example.com" }],
      send: () => ({ success: false, error })
    });
    const { alert } = await h.seed([{}]);

    await h.service.runAlert(alert, { asOf: new Date() });

    expect(h.deliveryFailures[0].channels[0].error).not.toMatch(/john|smith/);
  });

  test.each([
    ["after an earlier quoted phrase", '550 "Rejected: ', ' <"john sm'],
    ["right after its closing quote", "550 ", ' <"john smith"'],
    ["right after its @", "550 ", ' <"john smith"@'],
    ["after an escaped quote", "550 ", ' <"forward@route\\" john smith ex'],
    ["after a stray quote that redaction could pair with it", '550 Rejected" ', ' <"@route john smith']
  ])("never reports part of a quoted address cut %s", async (_case, start, cutAddress) => {
    const filler = Array.from({ length: 20 }, (_, index) => `<recipient-with-a-long-name-${index}@example.com>`).join(
      " "
    );
    const prefix = `${start}${filler} `;
    const error = `${prefix}${"x".repeat(1000 - prefix.length - cutAddress.length)}${cutAddress}${"z".repeat(60)}`;
    const h = buildHarness({
      targets: [{ id: "t1" }],
      recordsDeliveryFailures: true,
      recipients: [{ email: "external@example.com" }],
      send: () => ({ success: false, error })
    });
    const { alert } = await h.seed([{}]);

    await h.service.runAlert(alert, { asOf: new Date() });

    expect(h.deliveryFailures[0].channels[0].error).not.toMatch(/john|smith/);
  });

  test("redacts an address with an apostrophe from the reported error", async () => {
    const h = buildHarness({
      targets: [{ id: "t1" }],
      recordsDeliveryFailures: true,
      recipients: [{ email: "external@example.com" }],
      send: () => ({ success: false, error: "550 <john.smith'1@example.com> mailbox unavailable" })
    });
    const { alert } = await h.seed([{}]);

    await h.service.runAlert(alert, { asOf: new Date() });

    expect(h.deliveryFailures[0].channels[0].error).toBe("550 <[address]> mailbox unavailable");
  });

  test("reports refused plain addresses only, never a member's address", async () => {
    const h = buildHarness({
      targets: [{ id: "t1" }],
      allowsOneEmailToAllRecipients: true,
      recordsDeliveryFailures: true,
      recipients: [
        { userId: "u1", email: "member@example.com" },
        { email: "external@example.com" },
        { email: "ok@example.com" }
      ],
      send: () => ({ success: true, rejectedRecipients: ["member@example.com", "external@example.com"] })
    });
    const { alert, channels } = await h.seed([{ config: GROUPED }]);

    await h.service.runAlert(alert, { asOf: new Date() });

    expect(h.deliveryFailures).toHaveLength(1);
    expect(h.deliveryFailures[0]).toMatchObject({
      alertId: alert.id,
      status: "partial",
      channels: [
        {
          channelId: channels[0].id,
          channelName: channels[0].name,
          refusedRecipients: ["external@example.com"],
          refusedRecipientCount: 2
        }
      ]
    });
  });

  test("reports a failed run with the error's addresses redacted", async () => {
    const h = buildHarness({
      targets: [{ id: "t1" }],
      recordsDeliveryFailures: true,
      recipients: [{ email: "external@example.com" }],
      send: () => ({ success: false, error: "550 <external@example.com> mailbox unavailable" })
    });
    const { alert } = await h.seed([{}]);

    await h.service.runAlert(alert, { asOf: new Date() });

    expect(h.deliveryFailures[0]).toMatchObject({
      status: "failed",
      channels: [
        {
          error: "550 <[address]> mailbox unavailable",
          failedRecipients: ["external@example.com"],
          failedRecipientCount: 1
        }
      ]
    });
  });

  test("reports nothing when every email went out or only another channel type failed", async () => {
    const h = buildHarness({
      targets: [{ id: "t1" }],
      recordsDeliveryFailures: true,
      send: (input) =>
        input.channelType === AlertChannelType.Slack ? { success: false, error: "slack down" } : { success: true }
    });
    const { alert } = await h.seed([{}, { type: AlertChannelType.Slack }]);

    await h.service.runAlert(alert, { asOf: new Date() });

    expect(h.deliveryFailures).toHaveLength(0);
  });

  test("still reports the failure when the resource name lookup throws", async () => {
    const h = buildHarness({
      targets: [{ id: "t1" }],
      recordsDeliveryFailures: true,
      recipients: [{ email: "external@example.com" }],
      send: () => ({ success: false, error: "smtp down" })
    });
    h.registry.get(RESOURCE_TYPE)!.getResourceNames = async () => {
      throw new Error("lookup down");
    };
    const { alert } = await h.seed([{}], { resourceId: "resource-1" });

    await h.service.runAlert(alert, { asOf: new Date() });

    expect(h.deliveryFailures).toHaveLength(1);
    expect(h.deliveryFailures[0]).toMatchObject({ status: "failed", resourceName: null });
  });

  test("still finishes the run when recording the failure throws", async () => {
    const h = buildHarness({
      targets: [{ id: "t1" }],
      recipients: [{ email: "external@example.com" }],
      send: () => ({ success: false, error: "smtp down" })
    });
    h.registry.get(RESOURCE_TYPE)!.recordDeliveryFailure = async () => {
      throw new Error("audit down");
    };
    const { alert } = await h.seed([{}]);

    const outcome = await h.service.runAlert(alert, { asOf: new Date() });

    expect(outcome).toBe(AlertDispatchOutcome.DeliveryFailed);
    expect(h.stores.alertHistoryStore.runs(alert.id)).toHaveLength(1);
  });
});

describe("AlertDispatchService alert description", () => {
  const payloadSentFor = async (
    description: string | null,
    channelType = AlertChannelType.SlackApp,
    sendsAlertDescription = true
  ) => {
    const h = buildHarness({ targets: [{ id: "t1" }], sendsAlertDescription });
    const { alert } = await h.seed([{ type: channelType }], { description });
    await h.service.runAlert(alert, { asOf: new Date() });
    expect(h.sends).toHaveLength(1);
    return h.sends[0].payload;
  };

  test.each([AlertChannelType.SlackApp, AlertChannelType.Email])(
    "hands the %s channel the alert's description, trimmed, though the provider never set it",
    async (channelType) => {
      expect((await payloadSentFor("  Page the on-call.\n", channelType)).alert.description).toBe("Page the on-call.");
    }
  );

  test.each([null, "   \n "])("leaves the description off the payload when the alert's is %j", async (description) => {
    expect((await payloadSentFor(description)).alert.description).toBeUndefined();
  });

  test.each([AlertChannelType.SlackApp, AlertChannelType.Email])(
    "leaves the description off the %s payload when the provider doesn't send it",
    async (channelType) => {
      expect((await payloadSentFor("Page the on-call.", channelType, false)).alert.description).toBeUndefined();
    }
  );
});

describe("AlertDispatchService.runAlertForEvent", () => {
  test("asks the provider for the event's approvers when a channel names them", async () => {
    const approvers = { userIds: ["u2"], groupIds: ["g1"] };
    const h = buildHarness({ targets: [{ id: "t1" }], approvers });
    const { alert } = await h.seed(
      [{ recipients: [{ principalType: AlertPrincipalType.Approvers, principalId: randomUUID() }] }],
      EVENT_ALERT
    );

    await h.service.runAlertForEvent(alert, eventInput());

    expect(h.approverLookups).toEqual([{ eventType: OPENED_EVENT, targets: [{ id: "t1" }] }]);
    expect(h.resolveScopes).toEqual([{ approvers }]);
  });

  test("never asks for approvers when no channel names them", async () => {
    const h = buildHarness({ targets: [{ id: "t1" }], approvers: { userIds: ["u2"], groupIds: [] } });
    const { alert } = await h.seed([{}], EVENT_ALERT);

    await h.service.runAlertForEvent(alert, eventInput());

    expect(h.approverLookups).toEqual([]);
    expect(h.resolveScopes).toEqual([{ approvers: undefined }]);
  });

  test("a retried event skips channels created after the event happened", async () => {
    const h = buildHarness({ targets: [{ id: "t1" }] });
    const { alert, channels } = await h.seed([{}, { createdAt: new Date(Date.now() + 60_000) }], EVENT_ALERT);

    await h.service.runAlertForEvent(alert, eventInput());

    expect(h.sends).toHaveLength(1);
    expect(h.sends[0].channel.id).toBe(channels[0].id);

    const late = buildHarness({ targets: [{ id: "t1" }] });
    const lateSeed = await late.seed([{ createdAt: new Date(Date.now() + 60_000) }], EVENT_ALERT);
    expect(await late.service.runAlertForEvent(lateSeed.alert, eventInput())).toBe(AlertDispatchOutcome.NoChannels);
    expect(late.sends).toHaveLength(0);
  });

  test("delivers the targets the event named and files the run under the event id", async () => {
    const h = buildHarness({ targets: [{ id: "t1" }, { id: "t2" }] });
    const { alert, channels } = await h.seed([{}], EVENT_ALERT);

    const outcome = await h.service.runAlertForEvent(alert, eventInput());

    expect(outcome).toBe(AlertDispatchOutcome.DeliverySuccess);
    expect(h.sends).toHaveLength(1);
    expect(h.eventPayloads).toEqual([eventInput().payload]);
    const [entry] = h.stores.alertHistoryStore.runs(alert.id);
    expect(entry.deliveries).toEqual([
      { targetId: "t1", channelId: channels[0].id, channelType: "email", status: AlertRunStatus.Success }
    ]);
    expect(entry.eventId).toBe("7");
  });

  test("delivers the same target again even though it was just alerted on", async () => {
    const h = buildHarness({ targets: [{ id: "t1" }] });
    const { alert, channels } = await h.seed([{}], EVENT_ALERT);
    await h.seedHistory(alert.id, [{ targetId: "t1", channelId: channels[0].id }], "an-earlier-event");

    const outcome = await h.service.runAlertForEvent(alert, eventInput());

    expect(outcome).toBe(AlertDispatchOutcome.DeliverySuccess);
    expect(h.sends).toHaveLength(1);
  });

  test("reports no due targets when the event's targets no longer exist", async () => {
    const h = buildHarness({ targets: [] });
    const { alert } = await h.seed([{}], EVENT_ALERT);

    const outcome = await h.service.runAlertForEvent(alert, eventInput());

    expect(outcome).toBe(AlertDispatchOutcome.NoDueTargets);
    expect(h.stores.alertHistoryStore.runs(alert.id)).toHaveLength(0);
  });

  test("skips channels a previous attempt of the same event already delivered to", async () => {
    const h = buildHarness({ targets: [{ id: "t1" }] });
    const { alert, channels } = await h.seed(
      [{}, { type: AlertChannelType.Slack, config: SLACK_WEBHOOK }],
      EVENT_ALERT
    );
    await h.seedHistory(alert.id, [{ targetId: "t1", channelId: channels[0].id }], "7");

    const outcome = await h.service.runAlertForEvent(alert, eventInput());

    expect(outcome).toBe(AlertDispatchOutcome.DeliverySuccess);
    expect(h.sends.map((send) => send.channel.id)).toEqual([channels[1].id]);
    const runs = h.stores.alertHistoryStore.runs(alert.id);
    expect(runs[1].deliveries.map((d) => d.channelId)).toEqual([channels[1].id]);
  });

  test("a delivery recorded for a different event does not skip the channel", async () => {
    const h = buildHarness({ targets: [{ id: "t1" }] });
    const { alert, channels } = await h.seed([{}], EVENT_ALERT);
    await h.seedHistory(alert.id, [{ targetId: "t1", channelId: channels[0].id }], "6");

    expect(await h.service.runAlertForEvent(alert, eventInput())).toBe(AlertDispatchOutcome.DeliverySuccess);
  });

  test("returns NoChannels when every channel was already delivered to", async () => {
    const h = buildHarness({ targets: [{ id: "t1" }] });
    const { alert, channels } = await h.seed([{}], EVENT_ALERT);
    await h.seedHistory(alert.id, [{ targetId: "t1", channelId: channels[0].id }], "7");

    expect(await h.service.runAlertForEvent(alert, eventInput())).toBe(AlertDispatchOutcome.NoChannels);
  });

  test("returns NoProvider for a resource type nothing registered", async () => {
    const h = buildHarness({ targets: [{ id: "t1" }] });
    const { alert } = await h.seed([{}], { ...EVENT_ALERT, resourceType: "unregistered.type" });

    expect(await h.service.runAlertForEvent(alert, eventInput())).toBe(AlertDispatchOutcome.NoProvider);
  });

  test("still reports success when the history write fails after delivery", async () => {
    vi.useFakeTimers();
    const h = buildHarness({ targets: [{ id: "t1" }] });
    const { alert } = await h.seed([{}], EVENT_ALERT);
    const create = vi.spyOn(h.stores.alertHistoryStore, "create").mockRejectedValue(new Error("history unavailable"));

    const run = h.service.runAlertForEvent(alert, eventInput());
    await vi.runAllTimersAsync();

    expect(await run).toBe(AlertDispatchOutcome.DeliverySuccess);
    expect(h.sends).toHaveLength(1);
    expect(create).toHaveBeenCalledTimes(3);
    expect(h.stores.alertHistoryStore.runs(alert.id)).toHaveLength(0);
  });

  test("retries a failed history write and records it on a later attempt", async () => {
    vi.useFakeTimers();
    const h = buildHarness({ targets: [{ id: "t1" }] });
    const { alert } = await h.seed([{}], EVENT_ALERT);
    const create = vi
      .spyOn(h.stores.alertHistoryStore, "create")
      .mockRejectedValueOnce(new Error("history unavailable"));

    const run = h.service.runAlertForEvent(alert, eventInput());
    await vi.runAllTimersAsync();

    expect(await run).toBe(AlertDispatchOutcome.DeliverySuccess);
    expect(create).toHaveBeenCalledTimes(2);
    expect(h.stores.alertHistoryStore.runs(alert.id)).toHaveLength(1);
  });

  test("reads channels and prior deliveries from the primary on the event path", async () => {
    const h = buildHarness({ targets: [{ id: "t1" }] });
    const { alert } = await h.seed([{}], EVENT_ALERT);
    const channelRead = vi.spyOn(h.stores.alertChannelStore, "listByAlertId");
    const deliveredRead = vi.spyOn(h.stores.alertHistoryStore, "listDeliveredChannelIdsForEvent");

    await h.service.runAlertForEvent(alert, eventInput());

    expect(channelRead).toHaveBeenCalledWith(alert.id, { readFrom: ReadFrom.Primary });
    expect(deliveredRead).toHaveBeenCalledWith({ alertId: alert.id, eventId: "7" }, { readFrom: ReadFrom.Primary });
  });

  test("reports failure when every channel fails", async () => {
    const h = buildHarness({ targets: [{ id: "t1" }], send: () => ({ success: false, error: "smtp down" }) });
    const { alert } = await h.seed([{}], EVENT_ALERT);

    expect(await h.service.runAlertForEvent(alert, eventInput())).toBe(AlertDispatchOutcome.DeliveryFailed);
  });

  test("drops targets beyond a capped channel's limit from the event", async () => {
    const h = buildHarness({ targets: targetsOf(15) });
    const { alert } = await h.seed([{ type: AlertChannelType.PagerDuty }], EVENT_ALERT);

    await h.service.runAlertForEvent(alert, eventInput({ targetIds: targetsOf(15).map((t) => t.id) }));

    expect(h.deliveriesOf(alert.id)).toHaveLength(PAGERDUTY_CAP);
  });
});

describe("AlertDispatchService messages a later event can update", () => {
  const messageResolver: TAlertMessageResolver = {
    openingEvents: [OPENED_EVENT],
    closingEvents: ["test.resource.closed"],
    resolveTargets: async () => new Map()
  };

  const runEvent = async (opts: Partial<THarnessOptions>, targetIds: string[], preDelivered = false) => {
    const h = buildHarness({
      targets: targetsOf(3).map((_, i) => ({ id: `t${i + 1}` })),
      messageResolver,
      ...opts
    });
    const { alert, channels } = await h.seed([{ type: AlertChannelType.SlackApp }], EVENT_ALERT);
    if (preDelivered) await h.seedHistory(alert.id, [{ targetId: "t1", channelId: channels[0].id }], "7");
    const outcome = await h.service.runAlertForEvent(alert, eventInput({ targetIds }));
    return { ...h, alert, outcome };
  };

  test("marks a single-target opening message as resolvable and checks whether the target already closed", async () => {
    const h = await runEvent({}, ["t1"]);

    expect(h.sends[0].payload.resolvableTargetId).toBe("t1");
    expect(h.resolutionCalls).toEqual([
      { orgId: ORG_ID, projectId: null, resourceType: RESOURCE_TYPE, targetIds: ["t1"] }
    ]);
  });

  test("leaves a message covering several targets unmarked", async () => {
    const h = await runEvent({}, ["t1", "t2"]);

    expect(h.sends[0].payload.resolvableTargetId).toBeUndefined();
  });

  test("leaves messages unmarked for a provider without a resolver", async () => {
    const h = await runEvent({ messageResolver: undefined }, ["t1"]);

    expect(h.sends[0].payload.resolvableTargetId).toBeUndefined();
    expect(h.resolutionCalls).toHaveLength(0);
  });

  test("keeps the delivery outcome and retries only the update when the follow-up update throws", async () => {
    const h = await runEvent({ failMessageResolution: true }, ["t1"]);

    expect(h.outcome).toBe(AlertDispatchOutcome.DeliverySuccess);
    expect(h.emitted.map(({ type, data }) => ({ type, data }))).toEqual([
      {
        type: AlertMessageUpdateFailedEventV1.type,
        data: { orgId: ORG_ID, projectId: null, resourceType: RESOURCE_TYPE, targetIds: ["t1"] }
      }
    ]);
  });

  test("retries only the update when the follow-up update reports an error", async () => {
    const h = await runEvent({ resolutionErrors: ["C0123ABCD/1.1: ratelimited"] }, ["t1"]);

    expect(h.outcome).toBe(AlertDispatchOutcome.DeliverySuccess);
    expect(h.emitted.map((event) => event.type)).toEqual([AlertMessageUpdateFailedEventV1.type]);
  });

  test("keeps the delivery outcome when scheduling the retried update also fails", async () => {
    const h = await runEvent({ failMessageResolution: true, failEmit: true }, ["t1"]);

    expect(h.outcome).toBe(AlertDispatchOutcome.DeliverySuccess);
    expect(h.emitted).toEqual([]);
  });

  test("emits nothing when the follow-up update succeeds", async () => {
    const h = await runEvent({}, ["t1"]);

    expect(h.emitted).toEqual([]);
  });

  test("runs the follow-up update again on a retry whose channels were all delivered", async () => {
    const h = await runEvent({}, ["t1"], true);

    expect(h.outcome).toBe(AlertDispatchOutcome.NoChannels);
    expect(h.resolutionCalls).toHaveLength(1);
  });
});

describe("AlertDispatchService.runDispatchJob", () => {
  test("reads an alert that is gone as AlertNotFound under the unknown resource type", async () => {
    const h = buildHarness({ targets: [{ id: "t1" }] });

    const outcome = await h.service.runDispatchJob({ alertId: randomUUID() });

    expect(outcome).toBe(AlertDispatchOutcome.AlertNotFound);
    expect(h.metrics).toEqual([{ resourceType: "unknown", outcome: AlertDispatchOutcome.AlertNotFound }]);
  });

  test("reads an alert whose project is pending deletion as AlertNotFound", async () => {
    const projectId = randomUUID();
    const h = buildHarness({ targets: [{ id: "t1" }], deletingProjectIds: [projectId] });
    const { alert } = await h.seed([{}], { projectId });
    const alertRead = vi.spyOn(h.stores.alertStore, "findById");

    const outcome = await h.service.runDispatchJob({ alertId: alert.id });

    expect(outcome).toBe(AlertDispatchOutcome.AlertNotFound);
    expect(h.metrics).toEqual([{ resourceType: "unknown", outcome: AlertDispatchOutcome.AlertNotFound }]);
    expect(h.sends).toHaveLength(0);
    expect(alertRead).toHaveBeenCalledWith(alert.id, { readFrom: ReadFrom.Primary });
    expect(h.projectLookups).toEqual([{ ids: [projectId], options: { readFrom: ReadFrom.Primary } }]);
  });

  test("reads a disabled alert as AlertDisabled under its own resource type", async () => {
    const h = buildHarness({ targets: [{ id: "t1" }] });
    const { alert } = await h.seed([{}], { enabled: false });

    const outcome = await h.service.runDispatchJob({ alertId: alert.id });

    expect(outcome).toBe(AlertDispatchOutcome.AlertDisabled);
    expect(h.metrics).toEqual([{ resourceType: RESOURCE_TYPE, outcome: AlertDispatchOutcome.AlertDisabled }]);
    expect(h.sends).toHaveLength(0);
  });

  test("runs the alert as of the job's scheduled time and records its outcome", async () => {
    const h = buildHarness({ targets: [{ id: "t1" }] });
    const { alert } = await h.seed([{}]);
    const scheduledAt = "2026-12-01T00:00:00.000Z";

    const outcome = await h.service.runDispatchJob({ alertId: alert.id, scheduledAt });

    expect(outcome).toBe(AlertDispatchOutcome.DeliverySuccess);
    expect(h.scheduledCalls[0].asOf).toEqual(new Date(scheduledAt));
    expect(h.metrics).toEqual([{ resourceType: RESOURCE_TYPE, outcome: AlertDispatchOutcome.DeliverySuccess }]);
  });

  test("runs as of now when the job carries no scheduled time", async () => {
    const now = new Date("2026-12-05T10:00:00.000Z");
    const h = buildHarness({ targets: [{ id: "t1" }], now });
    const { alert } = await h.seed([{}]);

    await h.service.runDispatchJob({ alertId: alert.id });

    expect(h.scheduledCalls[0].asOf).toEqual(now);
  });

  test("rethrows a failing run without recording an outcome", async () => {
    const h = buildHarness({ targets: [{ id: "t1" }], scanError: new Error("scan failed") });
    const { alert } = await h.seed([{}]);

    await expect(h.service.runDispatchJob({ alertId: alert.id })).rejects.toThrow("scan failed");
    expect(h.metrics).toEqual([]);
  });

  test("records a non-delivery outcome such as NoChannels", async () => {
    const h = buildHarness({ targets: [{ id: "t1" }] });
    const { alert } = await h.seed([{ enabled: false }]);

    expect(await h.service.runDispatchJob({ alertId: alert.id })).toBe(AlertDispatchOutcome.NoChannels);
    expect(h.metrics).toEqual([{ resourceType: RESOURCE_TYPE, outcome: AlertDispatchOutcome.NoChannels }]);
  });
});

describe("AlertDispatchService.listEnabledAlertsForEvent", () => {
  const scopeOf = (projectId?: string) => ({
    orgId: ORG_ID,
    projectId,
    resourceType: RESOURCE_TYPE,
    resourceId: null,
    eventType: OPENED_EVENT
  });

  test("drops alerts whose project is pending deletion and reads the primary", async () => {
    const liveProject = randomUUID();
    const deletingProject = randomUUID();
    const h = buildHarness({ targets: [], deletingProjectIds: [deletingProject] });
    const live = await h.seed([{}], { ...EVENT_ALERT, projectId: liveProject });
    const deleting = await h.seed([{}], { ...EVENT_ALERT, projectId: deletingProject });
    const orgWide = await h.seed([{}], { ...EVENT_ALERT, projectId: null });
    const spy = vi.spyOn(h.stores.alertStore, "listEnabledForEvent");

    const alerts = await h.service.listEnabledAlertsForEvent(scopeOf());

    expect(alerts.map((alert) => alert.id).sort()).toEqual([live.alert.id, orgWide.alert.id].sort());
    expect(alerts.map((alert) => alert.id)).not.toContain(deleting.alert.id);
    expect(spy).toHaveBeenCalledWith(scopeOf(), { readFrom: ReadFrom.Primary });
    expect(h.projectLookups).toHaveLength(1);
    expect(h.projectLookups[0].options).toEqual({ readFrom: ReadFrom.Primary });
  });

  test("skips the project lookup when no alert has a project", async () => {
    const h = buildHarness({ targets: [] });
    await h.seed([{}], EVENT_ALERT);

    expect(await h.service.listEnabledAlertsForEvent(scopeOf())).toHaveLength(1);
    expect(h.projectLookups).toHaveLength(0);
  });
});

describe("AlertDispatchService.runDailyProcessing", () => {
  const NOW = new Date("2026-12-05T00:00:00.000Z");

  test("enqueues the enabled scheduled alerts of every registered resource type", async () => {
    const h = buildHarness({ targets: [], now: NOW });
    const a = await h.seed([{}]);
    const b = await h.seed([{}], { resourceType: OTHER_RESOURCE_TYPE });
    await h.seed([{}], { enabled: false });
    await h.seed([{}], EVENT_ALERT);
    await h.seed([{ enabled: false }]);
    await h.seed([{}], { resourceType: "unregistered.type" });

    await h.service.runDailyProcessing();

    expect(h.enqueued).toEqual([
      { alertIds: [a.alert.id], scheduledAt: NOW.toISOString() },
      { alertIds: [b.alert.id], scheduledAt: NOW.toISOString() }
    ]);
  });

  test("skips alerts whose project is pending deletion", async () => {
    const deletingProject = randomUUID();
    const h = buildHarness({ targets: [], now: NOW, deletingProjectIds: [deletingProject] });
    const live = await h.seed([{}], { projectId: randomUUID() });
    await h.seed([{}], { projectId: deletingProject });
    const orgWide = await h.seed([{}]);

    await h.service.runDailyProcessing();

    const queued = h.enqueued.flatMap((job) => job.alertIds);
    expect(queued.sort()).toEqual([live.alert.id, orgWide.alert.id].sort());
  });

  test("prunes history older than the retention window and keeps newer entries", async () => {
    const h = buildHarness({ targets: [] });
    const { alert, channels } = await h.seed([{}]);
    await h.seedHistory(alert.id, [{ targetId: "old", channelId: channels[0].id }]);
    await h.seedHistory(alert.id, [{ targetId: "new", channelId: channels[0].id }]);
    const [oldId] = h.stores.alertHistoryStore.entryIds(alert.id);
    h.stores.alertHistoryStore.backdate(oldId, new Date(Date.now() - (ALERT_HISTORY_RETENTION_DAYS + 1) * 86_400_000));

    await h.service.runDailyProcessing();

    expect(h.deliveriesOf(alert.id).map((d) => d.targetId)).toEqual(["new"]);
  });

  test("prunes in batches until one comes back short", async () => {
    const h = buildHarness({ targets: [] });
    const prune = vi
      .spyOn(h.stores.alertHistoryStore, "deleteBatchOlderThan")
      .mockResolvedValueOnce(5000)
      .mockResolvedValueOnce(5000)
      .mockResolvedValueOnce(3);

    await h.service.runDailyProcessing();

    expect(prune).toHaveBeenCalledTimes(3);
    expect(prune.mock.calls.every(([, limit]) => limit === 5000)).toBe(true);
  });

  test("stops pruning after the batch cap even if every batch is full", async () => {
    const h = buildHarness({ targets: [] });
    const prune = vi.spyOn(h.stores.alertHistoryStore, "deleteBatchOlderThan").mockResolvedValue(5000);

    await h.service.runDailyProcessing();

    expect(prune).toHaveBeenCalledTimes(20);
  });

  test("keeps pruning history when the stored Slack message prune throws", async () => {
    const h = buildHarness({ targets: [] });
    vi.spyOn(h.stores.alertSlackMessageStore, "deleteCreatedBefore").mockRejectedValue(new Error("db down"));
    const prune = vi.spyOn(h.stores.alertHistoryStore, "deleteBatchOlderThan").mockResolvedValue(0);

    await expect(h.service.runDailyProcessing()).resolves.toBeUndefined();

    expect(prune).toHaveBeenCalledTimes(1);
  });

  test("prunes stored Slack messages older than the retention window", async () => {
    const h = buildHarness({ targets: [], now: NOW });
    const prune = vi.spyOn(h.stores.alertSlackMessageStore, "deleteCreatedBefore");

    await h.service.runDailyProcessing();

    expect(prune).toHaveBeenCalledWith(new Date(NOW.getTime() - ALERT_HISTORY_RETENTION_DAYS * 86_400_000));
  });
});

describe("AlertDispatchService.listDeliveredTargets", () => {
  test("lists targets delivered on every channel, from the primary", async () => {
    const h = buildHarness({ targets: [] });
    const { alert, channels } = await h.seed([{}, {}]);
    await h.seedHistory(alert.id, [
      { targetId: "both", channelId: channels[0].id },
      { targetId: "both", channelId: channels[1].id },
      { targetId: "one", channelId: channels[0].id }
    ]);

    const delivered = await h.service.listDeliveredTargets({
      alertId: alert.id,
      channelIds: channels.map((channel) => channel.id),
      since: new Date(Date.now() - 60_000),
      targetIds: ["both", "one"]
    });

    expect(delivered.map((target) => target.targetId)).toEqual(["both"]);
    expect(delivered[0].deliveredOnEveryChannelSince).toBe(true);
  });
});
