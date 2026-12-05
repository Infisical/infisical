import { describe, expect, test, vi } from "vitest";

import { ReadFrom } from "@app/domains/lib/data-access";
import { ChatPostFailure, WorkflowIntegrationProvider } from "@app/domains/platform/workflow-integrations/ce/module";
import { FakeChatDeliveryService } from "@app/domains/platform/workflow-integrations/ce/testing/fake-chat-delivery-service";
import type { TSlackPayload } from "@app/lib/slack/slack-webhook";

import { AlertSlackMessage } from "../../models/alert-slack-message";
import { AlertMessageOutcome } from "../../models/enums";
import { FakeAlertChannelCiphers } from "../../testing/fake-alert-channel-ciphers";
import { InMemoryAlertSlackMessageStore } from "../../testing/in-memory-alert-slack-message-store";
import { buildResolvedSlackPayload } from "../channels/slack/slack-payload";
import { TAlertMessageResolution, TAlertSlackMessageWithSource, TResourceAlertProvider } from "../dependencies";
import { AlertMessageResolutionService } from "./service";

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const ORG_ID = "6f1f6f9e-4a4b-4a4b-8a8a-1f1f1f1f1f1f";
const PROJECT_ID = "1a1a1a1a-2b2b-4c4c-8d8d-3e3e3e3e3e3e";
const INTEGRATION_ID = "0b9a9d3e-1c1c-4c4c-9d9d-2e2e2e2e2e2e";
const RESOURCE_TYPE = "pam.folder";
const RESOLVED_AT = new Date("2026-11-27T19:13:00.000Z");

const original: TSlackPayload = {
  text: "PAM Access Request Alert: requests - Carol requested access",
  blocks: [{ type: "header", text: { type: "plain_text", text: "PAM Access Request Alert: requests" } }],
  attachments: [{ color: "#1f6feb", blocks: [{ type: "section", text: { type: "mrkdwn", text: "Carol requested" } }] }]
};

const approved: TAlertMessageResolution = {
  outcome: AlertMessageOutcome.Approved,
  resolvedAt: RESOLVED_AT,
  actorName: "Bernie",
  comment: "ok"
};

type TSource = NonNullable<TAlertSlackMessageWithSource["source"]>;

const channelConfig = (overrides: { workflowIntegrationId?: string; channels?: { id: string; name: string }[] } = {}) =>
  FakeAlertChannelCiphers.encode({
    workflowIntegrationId: INTEGRATION_ID,
    channels: [{ id: "C0123ABCD", name: "requests" }],
    ...overrides
  });

const liveSource = (overrides: Partial<TSource> = {}): TSource => ({
  alertEnabled: true,
  channelEnabled: true,
  channelEncryptedConfig: channelConfig(),
  channelProjectId: PROJECT_ID,
  isMember: true,
  ...overrides
});

const message = (overrides: { messageTs?: string; encryptedMessage?: Buffer; alertChannelId?: string } = {}) =>
  AlertSlackMessage.create({
    orgId: ORG_ID,
    alertId: "alert-1",
    alertChannelId: overrides.alertChannelId ?? "channel-1",
    workflowIntegrationId: INTEGRATION_ID,
    slackChannelId: "C0123ABCD",
    messageTs: overrides.messageTs ?? "1.1",
    resourceType: RESOURCE_TYPE,
    targetId: "request-1",
    encryptedMessage: overrides.encryptedMessage ?? FakeAlertChannelCiphers.encode(original)
  });

const setup = ({
  source = liveSource(),
  resolutions = new Map([["request-1", approved]]),
  withResolver = true
}: {
  source?: TSource | null;
  resolutions?: Map<string, TAlertMessageResolution>;
  withResolver?: boolean;
} = {}) => {
  let currentSource = source;
  const store = new InMemoryAlertSlackMessageStore(() => currentSource);
  const listCalls: unknown[][] = [];
  const listByTargets = store.listByTargets.bind(store);
  store.listByTargets = async (...args) => {
    listCalls.push(args);
    return listByTargets(...args);
  };

  const resolveTargets = vi.fn(async () => resolutions);
  const provider = {
    resourceType: RESOURCE_TYPE,
    ...(withResolver ? { messageResolver: { openingEvents: [], closingEvents: [], resolveTargets } } : {})
  } as unknown as TResourceAlertProvider;
  const registry = { get: (resourceType: string) => (resourceType === RESOURCE_TYPE ? provider : undefined) };

  const ciphers = new FakeAlertChannelCiphers();
  const chatDeliveryService = new FakeChatDeliveryService();
  const service = new AlertMessageResolutionService(registry, store, ciphers, chatDeliveryService);

  const stored = async () =>
    (await store.listByTargets({ orgId: ORG_ID, resourceType: RESOURCE_TYPE, targetIds: ["request-1"] })).map(
      ({ message: { id } }) => id
    );

  return {
    service,
    store,
    ciphers,
    chatDeliveryService,
    resolveTargets,
    listCalls,
    stored,
    setSource: (next: TSource | null) => {
      currentSource = next;
    },
    resolve: () =>
      service.resolveMessages({
        orgId: ORG_ID,
        projectId: PROJECT_ID,
        resourceType: RESOURCE_TYPE,
        targetIds: ["request-1"]
      })
  };
};

const slackOf = (update: FakeChatDeliveryService["updates"][number]) => {
  const record = update.message.toJSON();
  return record.provider === WorkflowIntegrationProvider.Slack ? record.slack : null;
};

describe("AlertMessageResolutionService.resolveMessages", () => {
  test("should edit each stored message of a closed target and forget it", async () => {
    // Setup
    const { store, resolve, chatDeliveryService, stored, listCalls } = setup();
    await store.create(message());

    // Action
    const errors = await resolve();

    // Assert
    expect(errors).toEqual([]);
    expect(chatDeliveryService.updates).toHaveLength(1);
    expect(chatDeliveryService.updates[0]).toMatchObject({
      orgId: ORG_ID,
      integrationId: INTEGRATION_ID,
      channelId: "C0123ABCD",
      messageId: "1.1",
      limits: { timeoutMs: 7000, retries: 2 }
    });
    expect(slackOf(chatDeliveryService.updates[0])).toEqual(buildResolvedSlackPayload(original, approved));
    expect(await stored()).toEqual([]);
    // A message posted a moment ago may not be on the replica yet.
    expect(listCalls[0]).toEqual([
      { orgId: ORG_ID, resourceType: RESOURCE_TYPE, targetIds: ["request-1"] },
      { readFrom: ReadFrom.Primary }
    ]);
  });

  test("should ask the resolver only about the targets that have messages", async () => {
    // Setup
    const { store, service, resolveTargets } = setup();
    await store.create(message());

    // Action
    await service.resolveMessages({
      orgId: ORG_ID,
      projectId: PROJECT_ID,
      resourceType: RESOURCE_TYPE,
      targetIds: ["request-1", "request-2"]
    });

    // Assert
    expect(resolveTargets).toHaveBeenCalledWith({ orgId: ORG_ID, projectId: PROJECT_ID, targetIds: ["request-1"] });
  });

  test("should skip the lookup when no message was stored", async () => {
    // Setup
    const { resolve, resolveTargets } = setup();

    // Action
    const errors = await resolve();

    // Assert
    expect(errors).toEqual([]);
    expect(resolveTargets).not.toHaveBeenCalled();
  });

  test("should do nothing for a resource type without a message resolver", async () => {
    // Setup
    const { store, resolve, listCalls, chatDeliveryService } = setup({ withResolver: false });
    await store.create(message());

    // Action
    const errors = await resolve();

    // Assert
    expect(errors).toEqual([]);
    expect(listCalls).toEqual([]);
    expect(chatDeliveryService.updates).toEqual([]);
  });

  test("should keep the message of a target that is still open", async () => {
    // Setup
    const { store, resolve, chatDeliveryService, stored } = setup({ resolutions: new Map() });
    const kept = message();
    await store.create(kept);

    // Action
    const errors = await resolve();

    // Assert
    expect(errors).toEqual([]);
    expect(chatDeliveryService.updates).toEqual([]);
    expect(await stored()).toEqual([kept.id]);
  });

  test("should forget a message Slack no longer has", async () => {
    // Setup
    const { store, resolve, chatDeliveryService, stored } = setup();
    chatDeliveryService.refuse("C0123ABCD", { failure: ChatPostFailure.Other, providerError: "message_not_found" });
    await store.create(message());

    // Action
    const errors = await resolve();

    // Assert
    expect(errors).toEqual([]);
    expect(await stored()).toEqual([]);
  });

  test("should keep the message and report the error when Slack fails for a transient reason", async () => {
    // Setup
    const { store, resolve, chatDeliveryService, stored } = setup();
    chatDeliveryService.refuse("C0123ABCD", { failure: ChatPostFailure.RateLimited, providerError: "ratelimited" });
    const kept = message();
    await store.create(kept);

    // Action
    const errors = await resolve();

    // Assert
    expect(errors).toEqual(["C0123ABCD/1.1: ratelimited"]);
    expect(await stored()).toEqual([kept.id]);
  });

  test.each([
    ["the alert is disabled", liveSource({ alertEnabled: false })],
    ["the channel is disabled", liveSource({ channelEnabled: false })],
    ["the channel was removed from the alert", liveSource({ isMember: false })],
    ["the alert or its channel no longer exists", null],
    [
      "the Slack channel was removed from the alert channel",
      liveSource({ channelEncryptedConfig: channelConfig({ channels: [{ id: "C0999ZZZZ", name: "other" }] }) })
    ],
    [
      "the alert channel now posts through another Slack integration",
      liveSource({
        channelEncryptedConfig: channelConfig({ workflowIntegrationId: "0b9a9d3e-1c1c-4c4c-9d9d-3f3f3f3f3f3f" })
      })
    ]
  ])("should forget the message without editing it when %s", async (_case, source) => {
    // Setup
    const { store, resolve, chatDeliveryService, stored } = setup({ source });
    await store.create(message());

    // Action
    const errors = await resolve();

    // Assert
    expect(errors).toEqual([]);
    expect(chatDeliveryService.updates).toEqual([]);
    expect(await stored()).toEqual([]);
  });

  test("should still edit a message whose alert was deleted with its resource", async () => {
    // Setup
    const { store, resolve, chatDeliveryService, stored, setSource, ciphers } = setup();
    await store.create(message());
    await store.detachFromAlerts(["alert-1"]);
    setSource(null);

    // Action
    const errors = await resolve();

    // Assert
    expect(errors).toEqual([]);
    expect(chatDeliveryService.updates).toHaveLength(1);
    expect(await stored()).toEqual([]);
    expect(ciphers.requested).toContainEqual({ orgId: ORG_ID, projectId: PROJECT_ID });
  });

  test("should check a detached message against the config its alert had when it was deleted", async () => {
    // Setup
    const { store, resolve, chatDeliveryService, stored, setSource } = setup({
      source: liveSource({ channelEncryptedConfig: channelConfig({ channels: [{ id: "C0999ZZZZ", name: "other" }] }) })
    });
    await store.create(message());
    await store.detachFromAlerts(["alert-1"]);
    setSource(liveSource());

    // Action
    const errors = await resolve();

    // Assert
    expect(errors).toEqual([]);
    expect(chatDeliveryService.updates).toEqual([]);
    expect(await stored()).toEqual([]);
  });

  test("should keep the message and ask for a retry when the alert channel can't be checked", async () => {
    // Setup
    const { store, resolve, chatDeliveryService, stored, ciphers } = setup();
    ciphers.failScopes.add(PROJECT_ID);
    const first = message();
    const second = message({ messageTs: "2.2" });
    await store.create(first);
    await store.create(second);

    // Action
    const errors = await resolve();

    // Assert
    expect(errors).toEqual([
      "C0123ABCD/1.1: could not check the alert channel",
      "C0123ABCD/2.2: could not check the alert channel"
    ]);
    expect(chatDeliveryService.updates).toEqual([]);
    expect(await stored()).toEqual([first.id, second.id]);
    // A failed key is asked for again by the next message rather than cached.
    expect(ciphers.requested.filter(({ projectId }) => projectId === PROJECT_ID)).toHaveLength(2);
  });

  test("should fetch each destination key once per run", async () => {
    // Setup
    const { store, resolve, ciphers } = setup();
    await store.create(message());
    await store.create(message({ messageTs: "2.2" }));

    // Action
    await resolve();

    // Assert
    expect(ciphers.requested).toEqual([{ orgId: ORG_ID }, { orgId: ORG_ID, projectId: PROJECT_ID }]);
  });

  test("should drop an unreadable message and still update the others", async () => {
    // Setup
    const { store, resolve, chatDeliveryService, stored } = setup();
    await store.create(message({ encryptedMessage: Buffer.from("not json") }));
    await store.create(message({ messageTs: "2.2" }));

    // Action
    const errors = await resolve();

    // Assert
    expect(errors).toEqual([]);
    expect(chatDeliveryService.updates.map((update) => update.messageId)).toEqual(["2.2"]);
    expect(await stored()).toEqual([]);
  });
});
