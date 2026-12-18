import { randomUUID } from "node:crypto";

import { KmsDataKey } from "@app/domains/platform/kms-core/ce/module";
import {
  ChatPostFailure,
  SlackDirectMessageReadiness,
  WorkflowIntegrationProvider
} from "@app/domains/platform/workflow-integrations/ce/module";
import { TSlackPayload } from "@app/lib/slack/slack-webhook";

import { ApprovalRequestStatus } from "../../models/enums";
import { step, userApprover } from "../../testing/approvals-fixture";
import { buildApprovals } from "../../testing/build-approvals";
import { SLACK_DECISION_BLOCK_ID, SlackApprovalAction } from "../helpers/slack-decision-blocks";

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() } }));

const INTEGRATION_ID = randomUUID();

const arrange = async (users: { name: string; isEmailVerified?: boolean; isActiveMember?: boolean }[]) => {
  const h = buildApprovals();
  const ids = users.map(() => randomUUID());
  const policy = await h.seed.policy({ steps: [step(ids.map((id) => userApprover(id)))] });
  users.forEach(({ name, isEmailVerified = true, isActiveMember = true }, index) => {
    h.directory.addUser(ids[index], name, "", { isEmailVerified });
    h.directory.addOrgMember(policy.organizationId, ids[index], { isActive: isActiveMember });
  });
  const request = await h.seed.request(policy);
  const onClose = vi.fn(async () => {});
  const send = (allowDecisions = true) =>
    h.module.approvalSlackDirectMessageService.send({
      request,
      recipientUserIds: new Set(ids),
      directMessage: {
        workflowIntegrationId: INTEGRATION_ID,
        allowDecisions,
        message: { text: "PAM access request", blocks: [] } as TSlackPayload
      },
      requestCloseRewrite: onClose
    });
  const stored = () =>
    h.stores.approvalSlackMessageStore.listByRequestIds({
      orgId: policy.organizationId,
      approvalRequestIds: [request.id]
    });
  return { ...h, ids, policy, request, send, stored, onClose };
};

describe("ApprovalSlackDirectMessageService.send", () => {
  it("should DM each verified approver with decision buttons and store where each DM landed", async () => {
    // Setup
    const { chatDelivery, send, stored, ids, request, policy, kms } = await arrange([{ name: "Ada" }]);
    chatDelivery.addSlackMember("ada@example.com", "U-ada");

    // Action
    await send();

    // Assert
    expect(chatDelivery.directMessages).toHaveLength(1);
    expect(JSON.stringify(chatDelivery.directMessages[0].message)).toContain(SlackApprovalAction.Approve);
    const [message] = await stored();
    expect(message.toJSON()).toEqual(
      expect.objectContaining({
        orgId: policy.organizationId,
        approvalRequestId: request.id,
        userId: ids[0],
        workflowIntegrationId: INTEGRATION_ID,
        slackUserId: "U-ada",
        slackChannelId: "DU-ada",
        messageTs: expect.any(String) as string
      })
    );
    expect(JSON.stringify(chatDelivery.directMessages[0].message)).toContain(message.id);
    const { decryptor } = await kms.kmsDataKeyService.createCipherPairWithDataKey({
      type: KmsDataKey.Organization,
      orgId: policy.organizationId
    });
    const copy = JSON.parse(decryptor({ cipherTextBlob: message.encryptedMessage }).toString()) as TSlackPayload;
    expect(JSON.stringify(copy.blocks)).toContain(`"block_id":"${SLACK_DECISION_BLOCK_ID}"`);
  });

  it("should send no decision buttons when decisions are off", async () => {
    // Setup
    const { chatDelivery, send } = await arrange([{ name: "Ada" }]);
    chatDelivery.addSlackMember("ada@example.com", "U-ada");

    // Action
    await send(false);

    // Assert
    expect(JSON.stringify(chatDelivery.directMessages[0].message)).not.toContain(SlackApprovalAction.Approve);
  });

  it.each([
    ["whose Infisical email is not verified", { isEmailVerified: false }],
    ["who is no longer an active member", { isActiveMember: false }]
  ])("should skip an approver %s", async (_, setup) => {
    // Setup
    const { chatDelivery, send, stored } = await arrange([{ name: "Ada", ...setup }]);
    chatDelivery.addSlackMember("ada@example.com", "U-ada");

    // Action
    await send();

    // Assert
    expect(chatDelivery.directMessages).toEqual([]);
    expect(await stored()).toEqual([]);
  });

  it("should send nothing through an integration that needs reconnecting", async () => {
    // Setup
    const { chatDelivery, send, stored } = await arrange([{ name: "Ada" }]);
    chatDelivery
      .addSlackMember("ada@example.com", "U-ada")
      .setSlackDirectMessageReadiness(SlackDirectMessageReadiness.NeedsReconnect);

    // Action
    await send();

    // Assert
    expect(chatDelivery.directMessages).toEqual([]);
    expect(await stored()).toEqual([]);
  });

  it("should send nothing through an integration that is gone", async () => {
    // Setup
    const { chatDelivery, send, stored } = await arrange([{ name: "Ada" }]);
    chatDelivery.addSlackMember("ada@example.com", "U-ada").markMissing(INTEGRATION_ID);

    // Action
    await send();

    // Assert
    expect(chatDelivery.directMessages).toEqual([]);
    expect(await stored()).toEqual([]);
  });

  it("should skip an approver with no Slack account and DM the rest", async () => {
    // Setup
    const { chatDelivery, send, stored, ids } = await arrange([{ name: "Ada" }, { name: "Bob" }]);
    chatDelivery.addSlackMember("bob@example.com", "U-bob");

    // Action
    await send();

    // Assert
    expect(chatDelivery.directMessages.map((message) => message.email)).toEqual(["bob@example.com"]);
    expect((await stored()).map((message) => message.userId)).toEqual([ids[1]]);
  });

  it("should send nothing for a request that closed before the first DM", async () => {
    // Setup
    const { chatDelivery, send, stored, stores, request, onClose } = await arrange([{ name: "Ada" }]);
    chatDelivery.addSlackMember("ada@example.com", "U-ada");
    await stores.approvalRequestStore.closePending({ ids: [request.id] }, ApprovalRequestStatus.Cancelled);

    // Action
    await send();

    // Assert
    expect(chatDelivery.directMessages).toEqual([]);
    expect(await stored()).toEqual([]);
    expect(onClose).not.toHaveBeenCalled();
  });

  it("should keep going past an approver Slack refuses", async () => {
    // Setup
    const { chatDelivery, send, stored, ids } = await arrange([{ name: "Ada" }, { name: "Bob" }]);
    chatDelivery
      .addSlackMember("ada@example.com", "U-ada")
      .addSlackMember("bob@example.com", "U-bob")
      .refuse("DU-ada", { failure: ChatPostFailure.Other, providerError: "cannot_dm_bot" });

    // Action
    await send();

    // Assert
    expect((await stored()).map((message) => message.userId)).toEqual([ids[1]]);
  });

  it("should stop and rewrite the sent DMs when the request closed while sending", async () => {
    // Setup
    const { chatDelivery, send, onClose, stores, request } = await arrange([{ name: "Ada" }, { name: "Bob" }]);
    chatDelivery.addSlackMember("ada@example.com", "U-ada").addSlackMember("bob@example.com", "U-bob");
    const sendDirectMessage = chatDelivery.sendSlackDirectMessage;
    chatDelivery.sendSlackDirectMessage = async (input) => {
      const result = await sendDirectMessage(input);
      await stores.approvalRequestStore.closePending({ ids: [request.id] }, ApprovalRequestStatus.Cancelled);
      return result;
    };

    // Action
    await send();

    // Assert
    expect(chatDelivery.directMessages).toHaveLength(1);
    expect(onClose).toHaveBeenCalledOnce();
  });
});

describe("ApprovalSlackDirectMessageService.rewriteClosed", () => {
  const arrangeSent = async () => {
    const h = await arrange([{ name: "Ada" }]);
    h.chatDelivery.addSlackMember("ada@example.com", "U-ada");
    await h.send();
    h.alertProviders.set("pam.access-request", {
      messageResolver: {
        openingEvents: [],
        closingEvents: [],
        resolveTargets: async ({ targetIds }: { targetIds: string[] }) =>
          new Map(targetIds.map((id) => [id, { outcome: "approved", resolvedAt: new Date() }]))
      }
    });
    const rewrite = (resourceType = "pam.access-request") =>
      h.module.approvalSlackDirectMessageService.rewriteClosed({
        orgId: h.policy.organizationId,
        resourceType,
        targetIds: [h.request.id, "not-a-uuid"]
      });
    return { ...h, rewrite };
  };

  it("should rewrite a closed request's DMs without decision buttons and forget them", async () => {
    // Setup
    const { rewrite, chatDelivery, stored } = await arrangeSent();

    // Action
    const errors = await rewrite();

    // Assert
    expect(errors).toEqual([]);
    expect(chatDelivery.updates).toHaveLength(1);
    expect(JSON.stringify(chatDelivery.updates[0].message)).not.toContain(SLACK_DECISION_BLOCK_ID);
    expect(await stored()).toEqual([]);
  });

  it("should mark the rewritten DM with the outcome the type's message resolver reports", async () => {
    // Setup
    const { rewrite, chatDelivery } = await arrangeSent();

    // Action
    await rewrite();

    // Assert
    const rewritten = chatDelivery.updates[0].message.toJSON();
    expect(rewritten.provider === WorkflowIntegrationProvider.Slack && rewritten.slack.text).toBe(
      "✅ Approved: PAM access request"
    );
    expect(chatDelivery.updates[0]).toEqual(
      expect.objectContaining({ integrationId: INTEGRATION_ID, channelId: "DU-ada" })
    );
  });

  it("should forget a DM Slack can no longer update", async () => {
    // Setup
    const { rewrite, chatDelivery, stored } = await arrangeSent();
    chatDelivery.refuse("DU-ada", { failure: ChatPostFailure.Other, providerError: "message_not_found" });

    // Action
    const errors = await rewrite();

    // Assert
    expect(errors).toEqual([]);
    expect(await stored()).toEqual([]);
  });

  it("should leave a DM whose request the message resolver does not report closed", async () => {
    // Setup
    const { rewrite, chatDelivery, stored, alertProviders } = await arrangeSent();
    alertProviders.set("pam.access-request", {
      messageResolver: { openingEvents: [], closingEvents: [], resolveTargets: async () => new Map() }
    });

    // Action
    const errors = await rewrite();

    // Assert
    expect(errors).toEqual([]);
    expect(chatDelivery.updates).toEqual([]);
    expect(await stored()).toHaveLength(1);
  });

  it("should leave the DMs alone for a resource type with no message resolver", async () => {
    // Setup
    const { rewrite, chatDelivery, stored } = await arrangeSent();

    // Action
    const errors = await rewrite("other");

    // Assert
    expect(errors).toEqual([]);
    expect(chatDelivery.updates).toEqual([]);
    expect(await stored()).toHaveLength(1);
  });

  it("should keep a DM Slack should be asked to update again", async () => {
    // Setup
    const { rewrite, chatDelivery, stored } = await arrangeSent();
    chatDelivery.refuse("DU-ada", { failure: ChatPostFailure.RateLimited, providerError: "ratelimited" });

    // Action
    const errors = await rewrite();

    // Assert
    expect(errors).toHaveLength(1);
    expect(await stored()).toHaveLength(1);
  });
});
