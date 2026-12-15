import { z } from "zod";

import { EventType } from "@app/ee/services/audit-log/audit-log-types";
import { ActorType } from "@app/lib/auth/actor-types";
import { AlertDispatchOutcome } from "@app/lib/telemetry/metrics";

import { AlertChannelType, TAlertPayload } from "./alert-channel-types";
import { alertEngineFactory, TAlertEngineDep } from "./alert-engine";
import { AlertMessageUpdateFailedEventV1 } from "./alert-events";
import { alertProviderRegistryFactory } from "./alert-provider-registry";
import {
  AlertPrincipalType,
  AlertRunStatus,
  AlertTriggerType,
  IResourceAlertProvider,
  TAlertContext,
  TAlertMessageResolver
} from "./alert-types";
import { ALERT_CHANNEL_REGISTRY } from "./channels/alert-channel-registry";

// logger is `export let logger` assigned by initLogger(), which unit tests don't run, so any
// channel-failure path (which logs) would otherwise dereference undefined. Mock it per-file.
vi.mock("@app/lib/logger", () => ({
  logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
  initLogger: () => {}
}));

// Stub outbound HTTP so PagerDuty/Slack/webhook sends resolve without a real network call. When
// failForTargetId is set, the matching PagerDuty event (keyed by dedup_key `${alertId}:${targetId}`)
// rejects, so a test can drive a single-target failure.
const httpControl = vi.hoisted(() => ({ failForTargetId: null as string | null }));

vi.mock("@app/lib/validator", async (importActual) => ({
  ...(await importActual<typeof import("@app/lib/validator")>()),
  safeRequest: {
    post: async (_url: string, body: { dedup_key?: string }) => {
      if (httpControl.failForTargetId && body?.dedup_key === `alert-1:${httpControl.failForTargetId}`) {
        throw new Error("pagerduty rejected event");
      }
      return { data: {} };
    }
  }
}));

type TTarget = { id: string };

const RESOURCE_TYPE = "test.resource";

const makeAlert = () => ({
  id: "alert-1",
  name: "test-alert",
  description: null,
  resourceType: RESOURCE_TYPE,
  resourceId: null,
  eventType: "test.resource.expiration",
  triggerType: "scheduled",
  condition: { alertBefore: "30d" },
  enabled: true,
  orgId: "org-1",
  projectId: null,
  createdByActorId: "11111111-1111-1111-1111-111111111111",
  createdByActorType: "user",
  createdAt: new Date(),
  updatedAt: new Date()
});

const makeProvider = (
  targets: TTarget[],
  onFindScheduledTargets?: () => void,
  onFindEventTargets?: (payload: Record<string, unknown>) => void,
  sendsAlertDescription?: boolean
): IResourceAlertProvider<TTarget> => ({
  resourceType: RESOURCE_TYPE,
  sendsAlertDescription,
  events: [
    { key: "test.resource.expiration", triggerType: AlertTriggerType.Scheduled, conditionSchema: z.any() },
    { key: "test.resource.opened", triggerType: AlertTriggerType.Event, conditionSchema: z.any() }
  ],
  findScheduledTargets: async () => {
    onFindScheduledTargets?.();
    return targets;
  },
  // Like a real provider, a target deleted between emit and delivery just drops out.
  findEventTargets: async ({ targetIds, payload }) => {
    onFindEventTargets?.(payload);
    return targets.filter((target) => targetIds.includes(target.id));
  },
  assertPermission: async () => undefined,
  assertResourceInScope: async () => undefined,
  targetId: (target) => target.id,
  buildViewUrl: async () => "https://app.infisical.com/x",
  buildPayload: (_alert: TAlertContext, matched: TTarget[], viewUrl: string): TAlertPayload => ({
    alert: {
      id: "alert-1",
      name: "test-alert",
      orgId: "org-1",
      resourceType: RESOURCE_TYPE,
      viewUrl
    },
    eventKey: "test.resource.expiration",
    eventLabel: "Expiration",
    webhookType: "com.infisical.test.resource.expiration",
    resourceKind: "Test Resource",
    resourceOwnerKind: "Test Owner",
    severity: "warning",
    summary: `${matched.length} expiring`,
    items: matched.map((target) => ({ id: target.id, title: target.id }))
  })
});

// A KMS mock whose decryptor is the identity function, so encryptedConfig is just JSON bytes.
const kmsServiceMock = {
  createCipherPairWithDataKey: async () => ({
    encryptor: ({ plainText }: { plainText: Buffer }) => ({ cipherTextBlob: plainText }),
    decryptor: ({ cipherTextBlob }: { cipherTextBlob: Buffer }) => cipherTextBlob
  })
};

const encConfig = (config: unknown) => Buffer.from(JSON.stringify(config));

type TDelivery = { targetId: string; channelId: string; channelType: string; status: string };

const buildEngine = (opts: {
  targets: TTarget[];
  channels: Array<{ id: string; channelType: string; encryptedConfig: Buffer; enabled: boolean; createdAt?: Date }>;
  recentlyAlerted?: Array<{ channelId: string; targetId: string }>;
  deliveredForEvent?: string[];
  recipients?: Array<{ userId?: string; email: string; firstName?: string | null }>;
  failEmail?: boolean;
  failEmailMessage?: string;
  failEmailFor?: string;
  rejectEmailFor?: string;
  failHistoryWrite?: boolean;
  failHistoryWriteTimes?: number;
  sendsAlertDescription?: boolean;
  messageResolver?: TAlertMessageResolver;
  failMessageResolution?: boolean;
  recordsFailedDeliveries?: boolean;
  failAuditWrite?: boolean;
  failResourceNames?: boolean;
  savedConfigs?: Record<string, Buffer>;
}) => {
  const registry = alertProviderRegistryFactory();
  let findScheduledTargetsCalls = 0;
  const eventPayloads: Record<string, unknown>[] = [];
  registry.register({
    ...makeProvider(
      opts.targets,
      () => {
        findScheduledTargetsCalls += 1;
      },
      (payload) => eventPayloads.push(payload),
      opts.sendsAlertDescription
    ),
    messageResolver: opts.messageResolver,
    recordsFailedDeliveries: opts.recordsFailedDeliveries,
    ...(opts.failResourceNames
      ? {
          getResourceNames: async () => {
            throw new Error("database unavailable");
          }
        }
      : {})
  } as IResourceAlertProvider);
  const resolveMessages = vi.fn(async () => {
    if (opts.failMessageResolution) throw new Error("slack down");
    return [] as string[];
  });

  const emittedEvents: Array<{ type: string; data: unknown }> = [];
  const sentMail: Array<{ recipients: string[] }> = [];
  const historyWrites: Array<{ deliveries: TDelivery[]; status: string; eventId?: string }> = [];
  const eventLookups: Array<{ alertId: string; eventId: string }> = [];
  const channelLookups: Array<{ enabled?: boolean; readFromPrimary?: boolean } | undefined> = [];
  let historyAttempts = 0;
  const primaryDb = { primary: true };
  const readHandles: { recipients?: unknown; resolver?: unknown } = {};
  const auditWrites: Array<{
    actor: unknown;
    orgId?: string;
    projectId?: string;
    event: { type: string; metadata: unknown };
  }> = [];
  // Tracks the peak number of overlapping sendMail calls so a test can assert the
  // run-wide delivery concurrency stays bounded. sendMail yields a macrotask before
  // resolving so concurrent sends genuinely overlap.
  let inFlightSends = 0;
  let peakConcurrentSends = 0;

  const engine = alertEngineFactory({
    alertChannelDAL: {
      findByAlertId: async (_alertId: string, filter?: { enabled?: boolean; readFromPrimary?: boolean }) => {
        channelLookups.push(filter);
        const channels = opts.channels.map((c) => ({ createdAt: new Date(0), name: `${c.id}-name`, ...c }));
        return filter?.enabled === undefined ? channels : channels.filter((c) => c.enabled === filter.enabled);
      }
    },
    alertChannelRecipientDAL: {
      primaryNode: () => primaryDb,
      // One recipient row per directed channel in the run, so each resolves its own list.
      findChannelConfigsWithRecipients: async (channelIds: string[], tx?: unknown) => {
        readHandles.recipients = tx;
        return channelIds.map((channelId) => ({
          channelId,
          encryptedConfig:
            opts.savedConfigs?.[channelId] ??
            (opts.channels.find((c) => c.id === channelId)?.encryptedConfig as Buffer),
          principalType: AlertPrincipalType.USER,
          principalId: "u1"
        }));
      }
    },
    alertHistoryDAL: {
      findRecentlyAlertedTargets: async () => opts.recentlyAlerted ?? [],
      findDeliveredChannelIdsForEvent: async (alertId: string, eventId: string) => {
        eventLookups.push({ alertId, eventId });
        return opts.deliveredForEvent ?? [];
      },
      createWithTargets: async (
        _alertId: string,
        options: { status: string; eventId?: string },
        deliveries: TDelivery[]
      ) => {
        historyAttempts += 1;
        if (opts.failHistoryWrite || historyAttempts <= (opts.failHistoryWriteTimes ?? 0)) {
          throw new Error("history table unavailable");
        }
        historyWrites.push({ deliveries, status: options.status, eventId: options.eventId });
        return {} as never;
      }
    },
    alertProviderRegistry: registry,
    alertMessageResolution: { resolveMessages },
    eventEmitter: {
      emit: async (events: Array<{ type: string; data: unknown }>) => {
        emittedEvents.push(...events);
      }
    },
    alertRecipientResolver: {
      resolveMany: async (rowsByChannel: Map<string, unknown[]>, _scope: unknown, tx?: unknown) => {
        readHandles.resolver = tx;
        const resolved = opts.recipients ?? [{ userId: "u1", email: "user@example.com", firstName: "U" }];
        return new Map([...rowsByChannel.keys()].map((channelId) => [channelId, resolved]));
      }
    },
    kmsDataKeyService: kmsServiceMock,
    auditLogService: {
      createAuditLog: async (entry: (typeof auditWrites)[number]) => {
        if (opts.failAuditWrite) throw new Error("audit log unavailable");
        auditWrites.push(entry);
      }
    },
    smtpService: {
      sendMail: async (opt: { recipients: string[] }) => {
        inFlightSends += 1;
        peakConcurrentSends = Math.max(peakConcurrentSends, inFlightSends);
        try {
          await new Promise((resolve) => {
            setTimeout(resolve, 2);
          });
          if (opts.failEmail) throw new Error(opts.failEmailMessage ?? "smtp down");
          if (opts.failEmailFor && opt.recipients.includes(opts.failEmailFor)) throw new Error("mailbox unavailable");
          const rejected = opt.recipients.filter((recipient) => recipient === opts.rejectEmailFor);
          if (rejected.length === opt.recipients.length) throw new Error("all recipients were rejected");
          sentMail.push({ recipients: opt.recipients });
          return { rejected };
        } finally {
          inFlightSends -= 1;
        }
      }
    }
  } as unknown as TAlertEngineDep);

  return {
    engine,
    sentMail,
    historyWrites,
    channelLookups,
    eventLookups,
    eventPayloads,
    resolveMessages,
    emittedEvents,
    auditWrites,
    readHandles,
    primaryDb,
    getHistoryAttempts: () => historyAttempts,
    getPeakConcurrentSends: () => peakConcurrentSends,
    getFindScheduledTargetsCalls: () => findScheduledTargetsCalls
  };
};

describe("alert engine", () => {
  test("dispatches email to resolved recipients and records a delivery per (target, channel)", async () => {
    const { engine, sentMail, historyWrites } = buildEngine({
      targets: [{ id: "t1" }, { id: "t2" }],
      channels: [{ id: "c-email", channelType: "email", encryptedConfig: encConfig({}), enabled: true }]
    });

    const outcome = await engine.runAlert(makeAlert());

    expect(outcome).toBe(AlertDispatchOutcome.DeliverySuccess);
    expect(sentMail).toHaveLength(1);
    expect(sentMail[0].recipients).toEqual(["user@example.com"]);
    expect(historyWrites).toHaveLength(1);
    expect(historyWrites[0].status).toBe(AlertRunStatus.SUCCESS);
    expect(historyWrites[0].deliveries).toEqual([
      { targetId: "t1", channelId: "c-email", channelType: "email", status: AlertRunStatus.SUCCESS },
      { targetId: "t2", channelId: "c-email", channelType: "email", status: AlertRunStatus.SUCCESS }
    ]);
  });

  test("records PagerDuty status per target so one failed event does not mark the rest failed", async () => {
    const { engine, historyWrites } = buildEngine({
      targets: [{ id: "t1" }, { id: "t2" }, { id: "t3" }],
      channels: [
        {
          id: "c-pd",
          channelType: "pagerduty",
          encryptedConfig: encConfig({ integrationKey: "a".repeat(32) }),
          enabled: true
        }
      ]
    });

    httpControl.failForTargetId = "t2";
    try {
      await engine.runAlert(makeAlert());
    } finally {
      httpControl.failForTargetId = null;
    }

    expect(historyWrites).toHaveLength(1);
    const byTarget = Object.fromEntries(historyWrites[0].deliveries.map((d) => [d.targetId, d.status]));
    // Only the target whose event failed is recorded FAILED; the others stay SUCCESS so they dedup
    // and are not re-sent next run.
    expect(byTarget).toEqual({
      t1: AlertRunStatus.SUCCESS,
      t2: AlertRunStatus.FAILED,
      t3: AlertRunStatus.SUCCESS
    });
  });

  test("dedups a target already delivered on the same channel within the window", async () => {
    const { engine, historyWrites } = buildEngine({
      targets: [{ id: "t1" }, { id: "t2" }],
      channels: [{ id: "c-email", channelType: "email", encryptedConfig: encConfig({}), enabled: true }],
      recentlyAlerted: [{ channelId: "c-email", targetId: "t1" }]
    });

    await engine.runAlert(makeAlert());

    expect(historyWrites).toHaveLength(1);
    expect(historyWrites[0].deliveries.map((d) => d.targetId)).toEqual(["t2"]);
  });

  test("re-fires a target on a channel that has not delivered it, even if another channel has", async () => {
    const { engine, sentMail, historyWrites } = buildEngine({
      targets: [{ id: "t1" }],
      channels: [
        { id: "c-email-1", channelType: "email", encryptedConfig: encConfig({}), enabled: true },
        { id: "c-email-2", channelType: "email", encryptedConfig: encConfig({}), enabled: true }
      ],
      // t1 was delivered on channel 1 but never on channel 2 → only channel 2 should fire.
      recentlyAlerted: [{ channelId: "c-email-1", targetId: "t1" }]
    });

    await engine.runAlert(makeAlert());

    expect(sentMail).toHaveLength(1);
    expect(historyWrites).toHaveLength(1);
    expect(historyWrites[0].deliveries).toEqual([
      { targetId: "t1", channelId: "c-email-2", channelType: "email", status: AlertRunStatus.SUCCESS }
    ]);
  });

  test("records FAILED deliveries when a channel fails so they are re-tried next run", async () => {
    const { engine, sentMail, historyWrites } = buildEngine({
      targets: [{ id: "t1" }],
      channels: [{ id: "c-email", channelType: "email", encryptedConfig: encConfig({}), enabled: true }],
      failEmail: true
    });

    const outcome = await engine.runAlert(makeAlert());

    // The run must not report success: a dropped notification has to be visible in telemetry.
    expect(outcome).toBe(AlertDispatchOutcome.DeliveryFailed);
    expect(sentMail).toHaveLength(0);
    expect(historyWrites).toHaveLength(1);
    expect(historyWrites[0].status).toBe(AlertRunStatus.FAILED);
    expect(historyWrites[0].deliveries).toEqual([
      { targetId: "t1", channelId: "c-email", channelType: "email", status: AlertRunStatus.FAILED }
    ]);
  });

  test("reports a partial run distinctly so one broken channel is not masked by a healthy one", async () => {
    const { engine, historyWrites } = buildEngine({
      targets: [{ id: "t1" }],
      channels: [
        { id: "c-email", channelType: "email", encryptedConfig: encConfig({}), enabled: true },
        {
          id: "c-slack",
          channelType: "slack",
          encryptedConfig: encConfig({ webhookUrl: "https://hooks.slack.com/services/x" }),
          enabled: true
        }
      ],
      failEmail: true
    });

    const outcome = await engine.runAlert(makeAlert());

    expect(outcome).toBe(AlertDispatchOutcome.DeliveryPartial);
    expect(historyWrites[0].status).toBe(AlertRunStatus.PARTIAL);
    expect(historyWrites[0].deliveries).toEqual([
      { targetId: "t1", channelId: "c-email", channelType: "email", status: AlertRunStatus.FAILED },
      { targetId: "t1", channelId: "c-slack", channelType: "slack", status: AlertRunStatus.SUCCESS }
    ]);
  });

  test("shows a run as partial without retrying when a channel reached only some of its destinations", async () => {
    const send = vi
      .spyOn(ALERT_CHANNEL_REGISTRY[AlertChannelType.SLACK_APP], "send")
      .mockResolvedValue({ success: true, error: "#security is archived." });
    const { engine, historyWrites } = buildEngine({
      targets: [{ id: "t1" }],
      channels: [{ id: "c-slack-app", channelType: "slack-app", encryptedConfig: encConfig({}), enabled: true }]
    });

    const outcome = await engine.runAlert(makeAlert());
    send.mockRestore();

    expect(outcome).toBe(AlertDispatchOutcome.DeliverySuccess);
    expect(historyWrites[0].status).toBe(AlertRunStatus.PARTIAL);
  });

  test("marks a directed channel SUCCESS when at least one recipient delivers, so healthy recipients are not re-spammed", async () => {
    const { engine, sentMail, historyWrites } = buildEngine({
      targets: [{ id: "t1" }],
      channels: [{ id: "c-email", channelType: "email", encryptedConfig: encConfig({}), enabled: true }],
      recipients: [
        { userId: "u1", email: "good@example.com" },
        { userId: "u2", email: "dead@example.com" }
      ],
      failEmailFor: "dead@example.com"
    });

    await engine.runAlert(makeAlert());

    // The healthy recipient still got the mail.
    expect(sentMail.flatMap((m) => m.recipients)).toEqual(["good@example.com"]);
    // The target is recorded SUCCESS despite the one bounce, so it won't re-fire (and re-spam the
    // healthy recipient) on the next run.
    expect(historyWrites).toHaveLength(1);
    expect(historyWrites[0].deliveries).toEqual([
      { targetId: "t1", channelId: "c-email", channelType: "email", status: AlertRunStatus.SUCCESS }
    ]);
  });

  test("sends one message to all recipients only on a channel whose config turns it on", async () => {
    const { engine, sentMail, historyWrites } = buildEngine({
      targets: [{ id: "t1" }],
      channels: [
        {
          id: "c-email-grouped",
          channelType: "email",
          encryptedConfig: encConfig({ sendOneEmailToAllRecipients: true }),
          enabled: true
        },
        { id: "c-email-separate", channelType: "email", encryptedConfig: encConfig({}), enabled: true }
      ],
      recipients: [
        { userId: "u1", email: "one@example.com" },
        { userId: "u2", email: "two@example.com" },
        { userId: "u3", email: "three@example.com" }
      ]
    });

    const outcome = await engine.runAlert(makeAlert());

    expect(outcome).toBe(AlertDispatchOutcome.DeliverySuccess);
    expect(sentMail).toHaveLength(4);
    expect(sentMail).toContainEqual({ recipients: ["one@example.com", "two@example.com", "three@example.com"] });
    expect(
      sentMail
        .filter((mail) => mail.recipients.length === 1)
        .flatMap((mail) => mail.recipients)
        .sort()
    ).toEqual(["one@example.com", "three@example.com", "two@example.com"]);
    expect(historyWrites[0].status).toBe(AlertRunStatus.SUCCESS);
  });

  test("splits a one-message channel at the per-message recipient limit and keeps it SUCCESS when one message fails", async () => {
    const recipients = Array.from({ length: 51 }, (_, i) => ({ userId: `u${i}`, email: `u${i}@example.com` }));
    const channels = [
      {
        id: "c-email",
        channelType: "email",
        encryptedConfig: encConfig({ sendOneEmailToAllRecipients: true }),
        enabled: true
      }
    ];

    const delivered = buildEngine({
      targets: [{ id: "t1" }],
      channels,
      recipients
    });
    await delivered.engine.runAlert(makeAlert());

    expect(delivered.sentMail.map((mail) => mail.recipients.length).sort((a, b) => b - a)).toEqual([50, 1]);
    expect(delivered.sentMail.flatMap((mail) => mail.recipients).sort()).toEqual(
      recipients.map((recipient) => recipient.email).sort()
    );

    const partlyFailed = buildEngine({
      targets: [{ id: "t1" }],
      channels,
      recipients,
      failEmailFor: "u50@example.com"
    });
    const outcome = await partlyFailed.engine.runAlert(makeAlert());

    expect(outcome).toBe(AlertDispatchOutcome.DeliverySuccess);
    expect(partlyFailed.sentMail).toHaveLength(1);
    expect(partlyFailed.sentMail[0].recipients).toHaveLength(50);
    expect(partlyFailed.historyWrites[0].deliveries).toEqual([
      { targetId: "t1", channelId: "c-email", channelType: "email", status: AlertRunStatus.SUCCESS }
    ]);
  });

  test("keeps a grouped channel SUCCESS and logs the count when the mail server refuses one of its addresses", async () => {
    const { logger } = await import("@app/lib/logger");
    const warn = vi.spyOn(logger, "warn");
    const { engine, historyWrites } = buildEngine({
      targets: [{ id: "t1" }],
      channels: [
        {
          id: "c-email",
          channelType: "email",
          encryptedConfig: encConfig({ sendOneEmailToAllRecipients: true }),
          enabled: true
        }
      ],
      recipients: [
        { userId: "u1", email: "good@example.com" },
        { userId: "u2", email: "dead@example.com" }
      ],
      rejectEmailFor: "dead@example.com"
    });

    const outcome = await engine.runAlert(makeAlert());

    expect(outcome).toBe(AlertDispatchOutcome.DeliverySuccess);
    expect(historyWrites[0].deliveries[0].status).toBe(AlertRunStatus.SUCCESS);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("[refused=1]"));
    expect(warn).not.toHaveBeenCalledWith(expect.stringContaining("dead@example.com"));
    warn.mockRestore();
  });

  test("fails a one-message channel when its only message is refused", async () => {
    const { engine, sentMail, historyWrites } = buildEngine({
      targets: [{ id: "t1" }],
      channels: [
        {
          id: "c-email",
          channelType: "email",
          encryptedConfig: encConfig({ sendOneEmailToAllRecipients: true }),
          enabled: true
        }
      ],
      recipients: [
        { userId: "u1", email: "good@example.com" },
        { userId: "u2", email: "dead@example.com" }
      ],
      failEmailFor: "dead@example.com"
    });

    const outcome = await engine.runAlert(makeAlert());

    expect(outcome).toBe(AlertDispatchOutcome.DeliveryFailed);
    expect(sentMail).toHaveLength(0);
    expect(historyWrites[0].deliveries).toEqual([
      { targetId: "t1", channelId: "c-email", channelType: "email", status: AlertRunStatus.FAILED }
    ]);
  });

  test("skips a directed channel with no resolved recipients rather than dispatching to undefined or failing the run", async () => {
    const { engine, sentMail, historyWrites } = buildEngine({
      targets: [{ id: "t1" }],
      channels: [{ id: "c-email", channelType: "email", encryptedConfig: encConfig({}), enabled: true }],
      recipients: [] // group emptied / user deleted at runtime
    });

    const outcome = await engine.runAlert(makeAlert());

    // Nobody to notify is customer config drift, not a delivery fault: it must stay out of
    // delivery_failed (which we alarm on) and leave no failed history row to re-read as an incident.
    expect(outcome).toBe(AlertDispatchOutcome.NoRecipients);
    // No send is attempted with an undefined recipient.
    expect(sentMail).toHaveLength(0);
    expect(historyWrites).toHaveLength(0);
  });

  test("dispatches the reachable channels when only some are directed-but-empty", async () => {
    const { engine, historyWrites } = buildEngine({
      targets: [{ id: "t1" }],
      channels: [
        { id: "c-email", channelType: "email", encryptedConfig: encConfig({}), enabled: true },
        {
          id: "c-slack",
          channelType: "slack",
          encryptedConfig: encConfig({ webhookUrl: "https://hooks.slack.com/services/x" }),
          enabled: true
        }
      ],
      recipients: []
    });

    const outcome = await engine.runAlert(makeAlert());

    // The empty email channel neither fails the run nor records a delivery it never attempted.
    expect(outcome).toBe(AlertDispatchOutcome.DeliverySuccess);
    expect(historyWrites).toHaveLength(1);
    expect(historyWrites[0].deliveries).toEqual([
      { targetId: "t1", channelId: "c-slack", channelType: "slack", status: AlertRunStatus.SUCCESS }
    ]);
  });

  test("caps a per-target channel (PagerDuty) at maxTargetsPerRun and defers the rest instead of marking them delivered", async () => {
    const { engine, historyWrites } = buildEngine({
      targets: Array.from({ length: 15 }, (_, i) => ({ id: `t${i}` })),
      channels: [
        {
          id: "c-pd",
          channelType: "pagerduty",
          encryptedConfig: encConfig({ integrationKey: "a".repeat(32) }),
          enabled: true
        }
      ]
    });

    await engine.runAlert(makeAlert());

    expect(historyWrites).toHaveLength(1);
    // Only the first 10 targets are dispatched and recorded; the other 5 get no history row, so they
    // are re-evaluated and paged on the next run rather than being silently marked delivered.
    expect(historyWrites[0].deliveries).toHaveLength(10);
    expect(historyWrites[0].deliveries.map((d) => d.targetId)).toEqual(Array.from({ length: 10 }, (_, i) => `t${i}`));
    expect(historyWrites[0].deliveries.every((d) => d.status === AlertRunStatus.SUCCESS)).toBe(true);
  });

  test("pages the deferred targets on a later run once the first batch is deduped", async () => {
    const { engine, historyWrites } = buildEngine({
      targets: Array.from({ length: 15 }, (_, i) => ({ id: `t${i}` })),
      channels: [
        {
          id: "c-pd",
          channelType: "pagerduty",
          encryptedConfig: encConfig({ integrationKey: "a".repeat(32) }),
          enabled: true
        }
      ],
      // First 10 already delivered on the previous run.
      recentlyAlerted: Array.from({ length: 10 }, (_, i) => ({ channelId: "c-pd", targetId: `t${i}` }))
    });

    await engine.runAlert(makeAlert());

    expect(historyWrites).toHaveLength(1);
    expect(historyWrites[0].deliveries.map((d) => d.targetId)).toEqual(["t10", "t11", "t12", "t13", "t14"]);
  });

  test("skips entirely when every channel already delivered every target", async () => {
    const { engine, historyWrites, sentMail } = buildEngine({
      targets: [{ id: "t1" }],
      channels: [{ id: "c-email", channelType: "email", encryptedConfig: encConfig({}), enabled: true }],
      recentlyAlerted: [{ channelId: "c-email", targetId: "t1" }]
    });

    const outcome = await engine.runAlert(makeAlert());

    // The outcome feeds the dispatched/no-op ratio metric, so it has to name the stage that
    // discarded the work rather than just reporting "nothing happened".
    expect(outcome).toBe(AlertDispatchOutcome.AllDeduped);
    expect(sentMail).toHaveLength(0);
    expect(historyWrites).toHaveLength(0);
  });

  test("bounds concurrent deliveries across the whole run with one shared limiter, not per channel", async () => {
    // 5 directed channels x 20 recipients = 100 sends. A per-channel limiter would allow
    // up to 5 x 10 = 50 in flight; the shared run-wide limiter must keep the peak <= 10.
    const channels = Array.from({ length: 5 }, (_, i) => ({
      id: `c-email-${i}`,
      channelType: "email",
      encryptedConfig: encConfig({}),
      enabled: true
    }));
    const recipients = Array.from({ length: 20 }, (_, i) => ({ userId: `u${i}`, email: `u${i}@example.com` }));
    const { engine, sentMail, getPeakConcurrentSends } = buildEngine({ targets: [{ id: "t1" }], channels, recipients });

    await engine.runAlert(makeAlert());

    expect(sentMail).toHaveLength(100);
    expect(getPeakConcurrentSends()).toBeLessThanOrEqual(10);
    // Sanity: sends actually overlapped, so the assertion above is meaningful.
    expect(getPeakConcurrentSends()).toBeGreaterThan(1);
  });

  test("writes no history and skips the resource scan when there are no enabled channels", async () => {
    const { engine, historyWrites, getFindScheduledTargetsCalls } = buildEngine({
      targets: [{ id: "t1" }],
      channels: [{ id: "c-email", channelType: "email", encryptedConfig: encConfig({}), enabled: false }]
    });

    const outcome = await engine.runAlert(makeAlert());

    expect(outcome).toBe(AlertDispatchOutcome.NoChannels);
    expect(historyWrites).toHaveLength(0);
    // The scan is the expensive part of a run; a channel-less alert must not pay for it daily.
    expect(getFindScheduledTargetsCalls()).toBe(0);
  });

  test("reports no due targets when nothing matches the condition", async () => {
    const { engine, historyWrites } = buildEngine({
      targets: [],
      channels: [{ id: "c-email", channelType: "email", encryptedConfig: encConfig({}), enabled: true }]
    });

    const outcome = await engine.runAlert(makeAlert());

    expect(outcome).toBe(AlertDispatchOutcome.NoDueTargets);
    expect(historyWrites).toHaveLength(0);
  });

  test("records failed and refused addresses in one audit event for a provider that asks for it", async () => {
    const { engine, auditWrites } = buildEngine({
      targets: [{ id: "t1" }],
      channels: [
        {
          id: "c-grouped",
          channelType: "email",
          encryptedConfig: encConfig({ sendOneEmailToAllRecipients: true }),
          enabled: true
        },
        { id: "c-separate", channelType: "email", encryptedConfig: encConfig({}), enabled: true }
      ],
      recipients: [{ userId: "u1", email: "good@example.com" }, { email: "refused@example.com" }],
      rejectEmailFor: "refused@example.com",
      recordsFailedDeliveries: true
    });

    await engine.runAlert(makeAlert());

    expect(auditWrites).toEqual([
      {
        actor: { type: ActorType.PLATFORM, metadata: {} },
        orgId: "org-1",
        event: {
          type: EventType.ALERT_DELIVERY_FAILED,
          metadata: {
            alertId: "alert-1",
            name: "test-alert",
            resourceType: RESOURCE_TYPE,
            resourceId: null,
            resourceName: null,
            eventType: "test.resource.expiration",
            status: "partial",
            channels: [
              {
                channelId: "c-grouped",
                channelName: "c-grouped-name",
                channelType: "email",
                refusedRecipients: ["refused@example.com"],
                refusedRecipientCount: 1
              },
              {
                channelId: "c-separate",
                channelName: "c-separate-name",
                channelType: "email",
                error: "all recipients were rejected",
                failedRecipients: ["refused@example.com"],
                failedRecipientCount: 1
              }
            ]
          }
        }
      }
    ]);
  });

  test("writes no audit event for a channel that is not email", async () => {
    const send = vi
      .spyOn(ALERT_CHANNEL_REGISTRY[AlertChannelType.SLACK_APP], "send")
      .mockResolvedValue({ success: false, error: "#security is archived." });
    const { engine, auditWrites } = buildEngine({
      targets: [{ id: "t1" }],
      channels: [{ id: "c-slack-app", channelType: "slack-app", encryptedConfig: encConfig({}), enabled: true }],
      recordsFailedDeliveries: true
    });

    await engine.runAlert(makeAlert());
    send.mockRestore();

    expect(auditWrites).toHaveLength(0);
  });

  test("marks the audit event failed when every email failed, even if another channel delivered", async () => {
    const send = vi
      .spyOn(ALERT_CHANNEL_REGISTRY[AlertChannelType.SLACK_APP], "send")
      .mockResolvedValue({ success: true });
    const { engine, auditWrites } = buildEngine({
      targets: [{ id: "t1" }],
      channels: [
        { id: "c-email", channelType: "email", encryptedConfig: encConfig({}), enabled: true },
        { id: "c-slack-app", channelType: "slack-app", encryptedConfig: encConfig({}), enabled: true }
      ],
      failEmail: true,
      recordsFailedDeliveries: true
    });

    await engine.runAlert(makeAlert());
    send.mockRestore();

    expect(auditWrites).toHaveLength(1);
    expect(auditWrites[0].event.metadata).toMatchObject({ status: "failed", channels: [{ channelId: "c-email" }] });
  });

  test("keeps at most 100 addresses per list in the audit event, with the full count", async () => {
    const recipients = Array.from({ length: 120 }, (_, i) => ({ email: `user${i}@example.com` }));
    const { engine, auditWrites } = buildEngine({
      targets: [{ id: "t1" }],
      channels: [
        {
          id: "c-email",
          channelType: "email",
          encryptedConfig: encConfig({ sendOneEmailToAllRecipients: true }),
          enabled: true
        }
      ],
      recipients,
      failEmail: true,
      recordsFailedDeliveries: true
    });

    await engine.runAlert(makeAlert());

    const channel = (
      auditWrites[0].event.metadata as { channels: { failedRecipients: string[]; failedRecipientCount: number }[] }
    ).channels[0];
    expect(channel.failedRecipients).toHaveLength(100);
    expect(channel.failedRecipientCount).toBe(120);
  });

  test("lists only plain email addresses in the audit event and counts members too", async () => {
    const { engine, auditWrites } = buildEngine({
      targets: [{ id: "t1" }],
      channels: [
        {
          id: "c-email",
          channelType: "email",
          encryptedConfig: encConfig({ sendOneEmailToAllRecipients: true }),
          enabled: true
        }
      ],
      recipients: [{ userId: "u1", email: "a@example.com" }, { email: "b@example.com" }],
      failEmail: true,
      recordsFailedDeliveries: true
    });

    await engine.runAlert(makeAlert());

    expect(auditWrites).toHaveLength(1);
    expect(auditWrites[0].event.metadata).toMatchObject({
      status: "failed",
      channels: [
        {
          channelId: "c-email",
          error: "smtp down",
          failedRecipients: ["b@example.com"],
          failedRecipientCount: 2
        }
      ]
    });
  });

  test("writes no audit event when every recipient got the alert", async () => {
    const { engine, auditWrites, sentMail } = buildEngine({
      targets: [{ id: "t1" }],
      channels: [{ id: "c-email", channelType: "email", encryptedConfig: encConfig({}), enabled: true }],
      recordsFailedDeliveries: true
    });

    await engine.runAlert(makeAlert());

    expect(sentMail).toHaveLength(1);
    expect(auditWrites).toEqual([]);
  });

  test("writes no audit event for a provider that does not ask for it", async () => {
    const { engine, auditWrites } = buildEngine({
      targets: [{ id: "t1" }],
      channels: [{ id: "c-email", channelType: "email", encryptedConfig: encConfig({}), enabled: true }],
      failEmail: true
    });

    await engine.runAlert(makeAlert());

    expect(auditWrites).toEqual([]);
  });

  test("still writes the audit event when the resource name lookup fails", async () => {
    const { engine, auditWrites } = buildEngine({
      targets: [{ id: "t1" }],
      channels: [{ id: "c-email", channelType: "email", encryptedConfig: encConfig({}), enabled: true }],
      failEmail: true,
      recordsFailedDeliveries: true,
      failResourceNames: true
    });

    await engine.runAlert({ ...makeAlert(), resourceId: "app-1" });

    expect(auditWrites).toHaveLength(1);
    expect(auditWrites[0].event.metadata).toMatchObject({ resourceId: "app-1", resourceName: null });
  });

  test("redacts addresses in the send error it records", async () => {
    const { engine, auditWrites } = buildEngine({
      targets: [{ id: "t1" }],
      channels: [{ id: "c-email", channelType: "email", encryptedConfig: encConfig({}), enabled: true }],
      recipients: [{ userId: "u1", email: "member@example.com" }],
      failEmail: true,
      failEmailMessage: "550 5.1.1 <member@example.com>: Recipient address rejected",
      recordsFailedDeliveries: true
    });

    await engine.runAlert(makeAlert());

    const { error } = (auditWrites[0].event.metadata as { channels: { error: string }[] }).channels[0];
    expect(error).toBe("550 5.1.1 <[address]>: Recipient address rejected");
  });

  test("records each distinct send error once in the audit event", async () => {
    const recipients = Array.from({ length: 120 }, (_, i) => ({ userId: `u${i}`, email: `user${i}@example.com` }));
    const { engine, auditWrites } = buildEngine({
      targets: [{ id: "t1" }],
      channels: [{ id: "c-email", channelType: "email", encryptedConfig: encConfig({}), enabled: true }],
      recipients,
      failEmail: true,
      recordsFailedDeliveries: true
    });

    await engine.runAlert(makeAlert());

    expect((auditWrites[0].event.metadata as { channels: { error: string }[] }).channels[0].error).toBe("smtp down");
  });

  test("keeps the run's outcome and history when the audit write fails", async () => {
    const { engine, historyWrites } = buildEngine({
      targets: [{ id: "t1" }],
      channels: [{ id: "c-email", channelType: "email", encryptedConfig: encConfig({}), enabled: true }],
      failEmail: true,
      recordsFailedDeliveries: true,
      failAuditWrite: true
    });

    const outcome = await engine.runAlert(makeAlert());

    expect(outcome).toBe(AlertDispatchOutcome.DeliveryFailed);
    expect(historyWrites).toHaveLength(1);
  });

  test("reads recipient rows and memberships from the primary", async () => {
    const { engine, readHandles, primaryDb } = buildEngine({
      targets: [{ id: "t1" }],
      channels: [{ id: "c-email", channelType: "email", encryptedConfig: encConfig({}), enabled: true }]
    });

    await engine.runAlert(makeAlert());

    expect(readHandles.recipients).toBe(primaryDb);
    expect(readHandles.resolver).toBe(primaryDb);
  });
});

describe("alert engine, alert description", () => {
  const payloadSentFor = async (
    description: string | null,
    channelType = AlertChannelType.SLACK_APP,
    sendsAlertDescription = true
  ) => {
    const send = vi.spyOn(ALERT_CHANNEL_REGISTRY[channelType], "send").mockResolvedValue({ success: true });
    try {
      const { engine } = buildEngine({
        targets: [{ id: "t1" }],
        channels: [{ id: "c-1", channelType, encryptedConfig: encConfig({}), enabled: true }],
        sendsAlertDescription
      });
      await engine.runAlert({ ...makeAlert(), description });
      expect(send).toHaveBeenCalledTimes(1);
      return send.mock.calls[0][0].payload;
    } finally {
      send.mockRestore();
    }
  };

  // Email is directed, so it sends once per recipient on a separate path from the undirected channels.
  test.each([AlertChannelType.SLACK_APP, AlertChannelType.EMAIL])(
    "hands the %s channel the alert's description, trimmed, though the provider never set it",
    async (channelType) => {
      expect((await payloadSentFor("  Page the on-call.\n", channelType)).alert.description).toBe("Page the on-call.");
    }
  );

  test.each([null, "   \n "])("leaves the description off the payload when the alert's is %j", async (description) => {
    expect((await payloadSentFor(description)).alert.description).toBeUndefined();
  });

  test.each([AlertChannelType.SLACK_APP, AlertChannelType.EMAIL])(
    "leaves the description off the %s payload when the provider doesn't send it",
    async (channelType) => {
      expect((await payloadSentFor("Page the on-call.", channelType, false)).alert.description).toBeUndefined();
    }
  );
});

describe("alert engine, event path", () => {
  const eventAlert = () => ({ ...makeAlert(), triggerType: "event", eventType: "test.resource.opened" });
  const EVENT = {
    eventId: "7",
    eventType: "test.resource.opened",
    occurredAt: new Date(),
    targetIds: ["t1"],
    payload: { targetIds: ["t1"], note: "x" }
  };

  test("a retried event skips channels created after the event happened", async () => {
    const { engine, sentMail } = buildEngine({
      targets: [{ id: "t1" }],
      channels: [
        { id: "c-old", channelType: "email", encryptedConfig: encConfig({}), enabled: true },
        {
          id: "c-new",
          channelType: "email",
          encryptedConfig: encConfig({}),
          enabled: true,
          createdAt: new Date(Date.now() + 60_000)
        }
      ]
    });

    await engine.runAlertForEvent(eventAlert(), EVENT);
    expect(sentMail).toHaveLength(1);

    const late = buildEngine({
      targets: [{ id: "t1" }],
      channels: [
        {
          id: "c-new",
          channelType: "email",
          encryptedConfig: encConfig({}),
          enabled: true,
          createdAt: new Date(Date.now() + 60_000)
        }
      ]
    });
    expect(await late.engine.runAlertForEvent(eventAlert(), EVENT)).toBe(AlertDispatchOutcome.NoChannels);
    expect(late.sentMail).toHaveLength(0);
  });

  test("delivers the targets the event named and files the run under the event id", async () => {
    const { engine, sentMail, historyWrites, eventPayloads } = buildEngine({
      targets: [{ id: "t1" }, { id: "t2" }],
      channels: [{ id: "c-email", channelType: "email", encryptedConfig: encConfig({}), enabled: true }]
    });

    const outcome = await engine.runAlertForEvent(eventAlert(), EVENT);

    expect(outcome).toBe(AlertDispatchOutcome.DeliverySuccess);
    expect(sentMail).toHaveLength(1);
    // The provider gets the emitter's whole payload, so an event can carry more than ids.
    expect(eventPayloads).toEqual([EVENT.payload]);
    expect(historyWrites[0].deliveries).toEqual([
      { targetId: "t1", channelId: "c-email", channelType: "email", status: AlertRunStatus.SUCCESS }
    ]);
    expect(historyWrites[0].eventId).toBe("7");
  });

  test("leaves the event id off history for scheduled runs", async () => {
    const { engine, historyWrites } = buildEngine({
      targets: [{ id: "t1" }],
      channels: [{ id: "c-email", channelType: "email", encryptedConfig: encConfig({}), enabled: true }]
    });

    await engine.runAlert(makeAlert());

    expect(historyWrites[0].eventId).toBeUndefined();
  });

  // A daily scan rediscovers the same target tomorrow and needs dedup. An event doesn't. Reintroduce
  // the dedup lookup on this path and this fails.
  test("delivers the same target again even though it was just alerted on", async () => {
    const { engine, sentMail } = buildEngine({
      targets: [{ id: "t1" }],
      channels: [{ id: "c-email", channelType: "email", encryptedConfig: encConfig({}), enabled: true }],
      recentlyAlerted: [{ channelId: "c-email", targetId: "t1" }]
    });

    const outcome = await engine.runAlertForEvent(eventAlert(), EVENT);

    expect(outcome).toBe(AlertDispatchOutcome.DeliverySuccess);
    expect(sentMail).toHaveLength(1);
  });

  test("reports no due targets when the event's targets no longer exist", async () => {
    const { engine, historyWrites } = buildEngine({
      targets: [],
      channels: [{ id: "c-email", channelType: "email", encryptedConfig: encConfig({}), enabled: true }]
    });

    const outcome = await engine.runAlertForEvent(eventAlert(), EVENT);

    expect(outcome).toBe(AlertDispatchOutcome.NoDueTargets);
    expect(historyWrites).toHaveLength(0);
  });

  // A retry must not re-notify a channel that already succeeded. The engine works that out from its
  // own history, so the outbox carries no state for it.
  test("skips channels a previous attempt of the same event already delivered to", async () => {
    const { engine, sentMail, historyWrites, eventLookups } = buildEngine({
      targets: [{ id: "t1" }],
      deliveredForEvent: ["c-email"],
      channels: [
        { id: "c-email", channelType: "email", encryptedConfig: encConfig({}), enabled: true },
        {
          id: "c-slack",
          channelType: "slack",
          encryptedConfig: encConfig({ webhookUrl: "https://hooks.slack.com/services/T/B/x" }),
          enabled: true
        }
      ]
    });

    const outcome = await engine.runAlertForEvent(eventAlert(), EVENT);

    expect(outcome).toBe(AlertDispatchOutcome.DeliverySuccess);
    expect(eventLookups).toEqual([{ alertId: "alert-1", eventId: "7" }]);
    expect(sentMail).toHaveLength(0);
    expect(historyWrites[0].deliveries.map((d) => d.channelId)).toEqual(["c-slack"]);
  });

  test("returns NoChannels when every channel was already delivered to", async () => {
    const { engine } = buildEngine({
      targets: [{ id: "t1" }],
      deliveredForEvent: ["c-email"],
      channels: [{ id: "c-email", channelType: "email", encryptedConfig: encConfig({}), enabled: true }]
    });

    const outcome = await engine.runAlertForEvent(eventAlert(), EVENT);

    expect(outcome).toBe(AlertDispatchOutcome.NoChannels);
  });

  // A history write that fails after the sends must not turn a delivered event into a retry, or the
  // retry re-notifies.
  test("still reports success when the history write fails after delivery", async () => {
    const { engine, sentMail } = buildEngine({
      targets: [{ id: "t1" }],
      channels: [{ id: "c-email", channelType: "email", encryptedConfig: encConfig({}), enabled: true }],
      failHistoryWrite: true
    });

    const outcome = await engine.runAlertForEvent(eventAlert(), EVENT);

    expect(outcome).toBe(AlertDispatchOutcome.DeliverySuccess);
    expect(sentMail).toHaveLength(1);
  });

  // The history row is both the dedup record and the event path's skip list. Once channels have sent,
  // retrying the insert is the only thing left that narrows the gap a transient failure opens.
  test("retries a failed history write and records it on a later attempt", async () => {
    const { engine, historyWrites, getHistoryAttempts } = buildEngine({
      targets: [{ id: "t1" }],
      channels: [{ id: "c-email", channelType: "email", encryptedConfig: encConfig({}), enabled: true }],
      failHistoryWriteTimes: 1
    });

    const outcome = await engine.runAlertForEvent(eventAlert(), EVENT);

    expect(outcome).toBe(AlertDispatchOutcome.DeliverySuccess);
    expect(getHistoryAttempts()).toBe(2);
    expect(historyWrites).toHaveLength(1);
  });

  // An empty channel read on the event path marks the event delivered for good, so it can't come from
  // a replica that hasn't seen the channel commit yet.
  test("sends with the channel setting saved alongside the recipients it reads", async () => {
    const recipients = [
      { userId: "u1", email: "a@example.com" },
      { userId: "u2", email: "b@example.com" }
    ];
    const { engine, sentMail } = buildEngine({
      targets: [{ id: "t1" }],
      channels: [
        {
          id: "c-email",
          channelType: "email",
          encryptedConfig: encConfig({ sendOneEmailToAllRecipients: true }),
          enabled: true
        }
      ],
      savedConfigs: { "c-email": encConfig({}) },
      recipients
    });

    await engine.runAlert(makeAlert());

    expect(sentMail.map((mail) => mail.recipients)).toEqual([["a@example.com"], ["b@example.com"]]);
  });

  test("reads channels from the primary on both the event and the scheduled path", async () => {
    const { engine, channelLookups } = buildEngine({
      targets: [{ id: "t1" }],
      channels: [{ id: "c-email", channelType: "email", encryptedConfig: encConfig({}), enabled: true }]
    });

    await engine.runAlertForEvent(eventAlert(), EVENT);
    await engine.runAlert(makeAlert());

    expect(channelLookups[0]).toEqual({ enabled: true, readFromPrimary: true });
    expect(channelLookups[1]).toEqual({ enabled: true, readFromPrimary: true });
  });

  test("reports failure when every channel fails", async () => {
    const { engine } = buildEngine({
      targets: [{ id: "t1" }],
      channels: [{ id: "c-email", channelType: "email", encryptedConfig: encConfig({}), enabled: true }],
      failEmail: true
    });

    const outcome = await engine.runAlertForEvent(eventAlert(), EVENT);

    expect(outcome).toBe(AlertDispatchOutcome.DeliveryFailed);
  });
});

describe("alert engine, messages a later event can update", () => {
  const eventAlert = () => ({ ...makeAlert(), triggerType: "event", eventType: "test.resource.opened" });
  const event = (targetIds: string[]) => ({
    eventId: "9",
    eventType: "test.resource.opened",
    occurredAt: new Date(),
    targetIds,
    payload: { targetIds }
  });
  const messageResolver: TAlertMessageResolver = {
    openingEvents: ["test.resource.opened"],
    closingEvents: ["test.resource.closed"],
    resolveTargets: async () => new Map()
  };
  const slackAppChannel = {
    id: "c-slack-app",
    channelType: "slack-app",
    encryptedConfig: encConfig({}),
    enabled: true
  };

  const runCapturingPayload = async (opts: Parameters<typeof buildEngine>[0], targetIds: string[]) => {
    const payloads: TAlertPayload[] = [];
    const send = vi
      .spyOn(ALERT_CHANNEL_REGISTRY[AlertChannelType.SLACK_APP], "send")
      .mockImplementation(async (ctx) => {
        payloads.push(ctx.payload);
        return { success: true };
      });
    const built = buildEngine(opts);
    const outcome = await built.engine.runAlertForEvent(eventAlert(), event(targetIds));
    send.mockRestore();
    return { ...built, outcome, payloads };
  };

  test("marks a single-target opening message as resolvable and checks whether the target already closed", async () => {
    const { payloads, resolveMessages } = await runCapturingPayload(
      { targets: [{ id: "t1" }], channels: [slackAppChannel], messageResolver },
      ["t1"]
    );

    expect(payloads[0].resolvableTargetId).toBe("t1");
    expect(resolveMessages).toHaveBeenCalledWith({
      orgId: "org-1",
      projectId: null,
      resourceType: RESOURCE_TYPE,
      targetIds: ["t1"]
    });
  });

  test("leaves a message covering several targets unmarked", async () => {
    const { payloads } = await runCapturingPayload(
      { targets: [{ id: "t1" }, { id: "t2" }], channels: [slackAppChannel], messageResolver },
      ["t1", "t2"]
    );

    expect(payloads[0].resolvableTargetId).toBeUndefined();
  });

  test("leaves messages unmarked for a provider without a resolver", async () => {
    const { payloads, resolveMessages } = await runCapturingPayload(
      { targets: [{ id: "t1" }], channels: [slackAppChannel] },
      ["t1"]
    );

    expect(payloads[0].resolvableTargetId).toBeUndefined();
    expect(resolveMessages).not.toHaveBeenCalled();
  });

  // Retrying the delivered event could post it twice when its history write failed.
  test("keeps the delivery outcome and retries only the update when the follow-up update fails", async () => {
    const { outcome, emittedEvents } = await runCapturingPayload(
      { targets: [{ id: "t1" }], channels: [slackAppChannel], messageResolver, failMessageResolution: true },
      ["t1"]
    );

    expect(outcome).toBe(AlertDispatchOutcome.DeliverySuccess);
    expect(emittedEvents.map(({ type, data }) => ({ type, data }))).toEqual([
      {
        type: AlertMessageUpdateFailedEventV1.type,
        data: { orgId: "org-1", projectId: null, resourceType: RESOURCE_TYPE, targetIds: ["t1"] }
      }
    ]);
  });

  test("emits nothing when the follow-up update succeeds", async () => {
    const { emittedEvents } = await runCapturingPayload(
      { targets: [{ id: "t1" }], channels: [slackAppChannel], messageResolver },
      ["t1"]
    );

    expect(emittedEvents).toEqual([]);
  });

  test("runs the follow-up update again on a retry whose channels were all delivered", async () => {
    const { outcome, resolveMessages } = await runCapturingPayload(
      { targets: [{ id: "t1" }], channels: [slackAppChannel], messageResolver, deliveredForEvent: ["c-slack-app"] },
      ["t1"]
    );

    expect(outcome).toBe(AlertDispatchOutcome.NoChannels);
    expect(resolveMessages).toHaveBeenCalledTimes(1);
  });
});
