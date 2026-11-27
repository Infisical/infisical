import { FakeChatDeliveryService } from "@app/domains/platform/workflow-integrations/ce/testing/fake-chat-delivery-service";
import { TSlackPayload } from "@app/lib/slack/slack-webhook";

import { alertMessageResolutionFactory } from "./alert-message-resolution-fns";
import { AlertMessageOutcome, TAlertMessageResolution } from "./alert-types";
import { SlackMessageUpdateResult, updateSlackAppMessage } from "./channels/alert-channel-slack-app-fns";
import { buildResolvedSlackPayload } from "./channels/alert-channel-slack-fns";

vi.mock("@app/lib/logger", () => ({
  logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
  initLogger: () => {}
}));

vi.mock("./channels/alert-channel-slack-app-fns", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./channels/alert-channel-slack-app-fns")>()),
  updateSlackAppMessage: vi.fn()
}));

const ORG_ID = "6f1f6f9e-4a4b-4a4b-8a8a-1f1f1f1f1f1f";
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

const storedMessage = (overrides: Record<string, unknown> = {}) => ({
  id: "msg-1",
  orgId: ORG_ID,
  workflowIntegrationId: "0b9a9d3e-1c1c-4c4c-9d9d-2e2e2e2e2e2e",
  slackChannelId: "C0123ABCD",
  messageTs: "1.1",
  resourceType: "pam.folder",
  targetId: "request-1",
  encryptedMessage: Buffer.from(JSON.stringify(original)),
  alertId: "alert-1",
  alertChannelId: "channel-1",
  alertEnabled: true,
  channelEnabled: true,
  membershipId: "membership-1",
  channelProjectId: "project-1",
  channelEncryptedConfig: Buffer.from(
    JSON.stringify({
      workflowIntegrationId: "0b9a9d3e-1c1c-4c4c-9d9d-2e2e2e2e2e2e",
      channels: [{ id: "C0123ABCD", name: "requests" }]
    })
  ),
  ...overrides
});

const setup = ({
  messages = [storedMessage()],
  resolutions = new Map([["request-1", approved]])
}: { messages?: ReturnType<typeof storedMessage>[]; resolutions?: Map<string, TAlertMessageResolution> } = {}) => {
  const resolveTargets = vi.fn(async () => resolutions);
  const kmsDataKeyService = {
    createCipherPairWithDataKey: vi.fn(async () => ({
      encryptor: vi.fn(),
      decryptor: ({ cipherTextBlob }: { cipherTextBlob: Buffer }) => cipherTextBlob
    }))
  };
  const deleteById = vi.fn(async () => ({}));
  const service = alertMessageResolutionFactory({
    alertProviderRegistry: {
      get: () => ({ messageResolver: { openingEvents: [], closingEvents: [], resolveTargets } }) as never
    },
    alertSlackMessageDAL: { findByTargets: vi.fn(async () => messages) as never, deleteById: deleteById as never },
    chatDeliveryService: new FakeChatDeliveryService(),
    kmsDataKeyService: kmsDataKeyService as never
  });
  const resolve = () =>
    service.resolveMessages({
      orgId: ORG_ID,
      projectId: "project-1",
      resourceType: "pam.folder",
      targetIds: ["request-1"]
    });
  return { resolve, resolveTargets, deleteById, kmsDataKeyService };
};

const updateMock = vi.mocked(updateSlackAppMessage);

describe("buildResolvedSlackPayload", () => {
  test("adds the outcome, who decided and when, and recolors the message", () => {
    const resolved = buildResolvedSlackPayload(original, {
      outcome: AlertMessageOutcome.Denied,
      resolvedAt: RESOLVED_AT,
      actorName: "Bernie <admin>",
      comment: "Not now"
    });

    expect(resolved.text).toBe(`❌ Denied: ${original.text}`);
    expect(resolved.blocks[0]).toEqual({
      type: "header",
      text: { type: "plain_text", text: "❌ Denied · PAM Access Request Alert: requests" }
    });
    expect(resolved.blocks).toContainEqual({
      type: "section",
      text: {
        type: "mrkdwn",
        text: "*Denied* by Bernie &lt;admin&gt; · <!date^1795806780^{date_short_pretty} at {time}|Fri, 27 Nov 2026 19:13:00 GMT>"
      }
    });
    expect(resolved.blocks.at(-1)).toEqual({
      type: "rich_text",
      elements: [
        { type: "rich_text_section", elements: [{ type: "text", text: "Reviewer Comment", style: { bold: true } }] },
        { type: "rich_text_quote", elements: [{ type: "text", text: "Not now" }] }
      ]
    });
    expect(resolved.attachments?.[0]).toEqual({ ...original.attachments?.[0], color: "#da3633" });
  });

  test("keeps user text on one line without Slack formatting, so it can't pass for a decision", () => {
    const resolved = buildResolvedSlackPayload(original, {
      outcome: AlertMessageOutcome.BreakGlass,
      resolvedAt: RESOLVED_AT,
      actorName: "*Carol*\nTester",
      comment: "urgent fix\n*✅ Approved* by alice"
    });

    expect(JSON.stringify(resolved.blocks.at(-2))).toContain("by Carol Tester ·");
    expect(resolved.blocks.at(-1)).toEqual({
      type: "rich_text",
      elements: [
        { type: "rich_text_section", elements: [{ type: "text", text: "Break-Glass Reason", style: { bold: true } }] },
        { type: "rich_text_quote", elements: [{ type: "text", text: "urgent fix *✅ Approved* by alice" }] }
      ]
    });
  });

  test("never cuts the header through an emoji", () => {
    const resolved = buildResolvedSlackPayload(
      { ...original, blocks: [{ type: "header", text: { type: "plain_text", text: `${"x".repeat(135)}🔐🔐🔐` } }] },
      approved
    );

    const header = resolved.blocks[0] as { text: { text: string } };
    const isLoneSurrogate = (char: string) =>
      (char.codePointAt(0) ?? 0) >= 0xd800 && (char.codePointAt(0) ?? 0) <= 0xdfff;
    expect(header.text.text.length).toBeLessThanOrEqual(150);
    expect(header.text.text.endsWith("x…")).toBe(true);
    expect([...header.text.text].some(isLoneSurrogate)).toBe(false);
  });

  test("keeps a long alert name within Slack's header limit", () => {
    const longHeader: TSlackPayload = {
      ...original,
      blocks: [{ type: "header", text: { type: "plain_text", text: `PAM Access Request Alert: ${"x".repeat(200)}` } }]
    };

    const resolved = buildResolvedSlackPayload(longHeader, approved);

    const { text } = (resolved.blocks[0] as { text: { text: string } }).text;
    expect(text.startsWith("✅ Approved · PAM Access Request Alert")).toBe(true);
    expect(text.length).toBeLessThanOrEqual(150);
  });

  test("truncates a long comment", () => {
    const resolved = buildResolvedSlackPayload(original, { ...approved, comment: "x".repeat(5000) });

    const { text } = (resolved.blocks.at(-1) as { elements: { elements: { text: string }[] }[] }).elements[1]
      .elements[0];
    expect(text.length).toBeLessThan(1100);
    expect(text.endsWith("…")).toBe(true);
  });

  test("shows a cancellation without an actor or comment", () => {
    const resolved = buildResolvedSlackPayload(original, {
      outcome: AlertMessageOutcome.Cancelled,
      resolvedAt: RESOLVED_AT,
      comment: "ignored"
    });

    expect(resolved.blocks).toHaveLength(original.blocks.length + 1);
    expect(JSON.stringify(resolved.blocks.at(-1))).toContain("*Cancelled* · ");
    expect(JSON.stringify(resolved.blocks[0])).toContain("🚫 Cancelled · PAM Access Request Alert");
  });
});

describe("alertMessageResolution.resolveMessages", () => {
  beforeEach(() => {
    updateMock.mockReset();
  });

  test("edits each stored message of a closed target and forgets it", async () => {
    updateMock.mockResolvedValue({ result: SlackMessageUpdateResult.Updated });
    const { resolve, deleteById } = setup();

    await expect(resolve()).resolves.toEqual([]);
    expect(updateMock).toHaveBeenCalledWith(expect.anything(), {
      orgId: ORG_ID,
      workflowIntegrationId: "0b9a9d3e-1c1c-4c4c-9d9d-2e2e2e2e2e2e",
      slackChannelId: "C0123ABCD",
      messageTs: "1.1",
      message: buildResolvedSlackPayload(original, approved)
    });
    expect(deleteById).toHaveBeenCalledWith("msg-1");
  });

  test("skips the lookup when no message was stored", async () => {
    const { resolve, resolveTargets } = setup({ messages: [] });

    await expect(resolve()).resolves.toEqual([]);
    expect(resolveTargets).not.toHaveBeenCalled();
  });

  test("keeps the message of a target that is still open", async () => {
    const { resolve, deleteById } = setup({ resolutions: new Map() });

    await expect(resolve()).resolves.toEqual([]);
    expect(updateMock).not.toHaveBeenCalled();
    expect(deleteById).not.toHaveBeenCalled();
  });

  test("forgets a message Slack no longer has", async () => {
    updateMock.mockResolvedValue({ result: SlackMessageUpdateResult.Gone, error: "message_not_found" });
    const { resolve, deleteById } = setup();

    await expect(resolve()).resolves.toEqual([]);
    expect(deleteById).toHaveBeenCalledWith("msg-1");
  });

  test("keeps the message and reports the error when Slack fails for a transient reason", async () => {
    updateMock.mockResolvedValue({ result: SlackMessageUpdateResult.Retry, error: "ratelimited" });
    const { resolve, deleteById } = setup();

    await expect(resolve()).resolves.toEqual(["C0123ABCD/1.1: ratelimited"]);
    expect(deleteById).not.toHaveBeenCalled();
  });

  test.each([
    ["the alert is disabled", { alertEnabled: false }],
    ["the channel is disabled", { channelEnabled: false }],
    ["the channel was removed from the alert", { membershipId: null }],
    [
      "the Slack channel was removed from the alert channel",
      {
        channelEncryptedConfig: Buffer.from(
          JSON.stringify({
            workflowIntegrationId: "0b9a9d3e-1c1c-4c4c-9d9d-2e2e2e2e2e2e",
            channels: [{ id: "C0999ZZZZ", name: "other" }]
          })
        )
      }
    ],
    [
      "the alert channel now posts through another Slack integration",
      {
        channelEncryptedConfig: Buffer.from(
          JSON.stringify({
            workflowIntegrationId: "0b9a9d3e-1c1c-4c4c-9d9d-3f3f3f3f3f3f",
            channels: [{ id: "C0123ABCD", name: "requests" }]
          })
        )
      }
    ]
  ])("forgets the message without editing it when %s", async (_case, overrides) => {
    const { resolve, deleteById } = setup({ messages: [storedMessage(overrides)] });

    await expect(resolve()).resolves.toEqual([]);
    expect(updateMock).not.toHaveBeenCalled();
    expect(deleteById).toHaveBeenCalledWith("msg-1");
  });

  const detachedMessage = (channels: { id: string; name: string }[]) =>
    storedMessage({
      alertId: null,
      alertChannelId: null,
      alertEnabled: null,
      channelEnabled: null,
      membershipId: null,
      channelEncryptedConfig: null,
      channelProjectId: null,
      detachedProjectId: "project-1",
      detachedEncryptedConfig: Buffer.from(
        JSON.stringify({ workflowIntegrationId: "0b9a9d3e-1c1c-4c4c-9d9d-2e2e2e2e2e2e", channels })
      )
    });

  test("still edits a message whose alert was deleted with its resource", async () => {
    updateMock.mockResolvedValue({ result: SlackMessageUpdateResult.Updated });
    const { resolve, deleteById } = setup({ messages: [detachedMessage([{ id: "C0123ABCD", name: "requests" }])] });

    await expect(resolve()).resolves.toEqual([]);
    expect(updateMock).toHaveBeenCalledTimes(1);
    expect(deleteById).toHaveBeenCalledWith("msg-1");
  });

  test("checks a detached message against the config its alert had when it was deleted", async () => {
    const { resolve, deleteById } = setup({ messages: [detachedMessage([{ id: "C0999ZZZZ", name: "other" }])] });

    await expect(resolve()).resolves.toEqual([]);
    expect(updateMock).not.toHaveBeenCalled();
    expect(deleteById).toHaveBeenCalledWith("msg-1");
  });

  test("keeps the message and asks for a retry when the alert channel can't be checked", async () => {
    const { resolve, deleteById, kmsDataKeyService } = setup();
    kmsDataKeyService.createCipherPairWithDataKey
      .mockResolvedValueOnce({
        encryptor: vi.fn(),
        decryptor: (blob: { cipherTextBlob: Buffer }) => blob.cipherTextBlob
      })
      .mockRejectedValueOnce(new Error("kms unavailable"));

    await expect(resolve()).resolves.toEqual(["C0123ABCD/1.1: could not check the alert channel"]);
    expect(updateMock).not.toHaveBeenCalled();
    expect(deleteById).not.toHaveBeenCalled();
  });

  test("drops an unreadable message and still updates the others", async () => {
    updateMock.mockResolvedValue({ result: SlackMessageUpdateResult.Updated });
    const { resolve, deleteById } = setup({
      messages: [
        storedMessage({ id: "broken", encryptedMessage: Buffer.from("not json") }),
        storedMessage({ id: "msg-2", messageTs: "2.2" })
      ]
    });

    await expect(resolve()).resolves.toEqual([]);
    expect(updateMock).toHaveBeenCalledTimes(1);
    expect(deleteById).toHaveBeenCalledWith("broken");
    expect(deleteById).toHaveBeenCalledWith("msg-2");
  });
});
