import { describe, expect, it, vi } from "vitest";

import { TApprovalRequests } from "@app/db/schemas";
import { FakeKmsCore } from "@app/domains/platform/kms-core/ce/testing/fake-kms-core";
import { ChatPostFailure, SlackDirectMessageReadiness } from "@app/domains/platform/workflow-integrations/ce/module";
import { FakeChatDeliveryService } from "@app/domains/platform/workflow-integrations/ce/testing/fake-chat-delivery-service";
import { TSlackPayload } from "@app/lib/slack/slack-webhook";

import { ApprovalRequestStatus } from "../approval-policy-enums";
import {
  isActiveOrgMember,
  sendApprovalSlackDirectMessages,
  SLACK_DECISION_BLOCK_ID,
  SlackApprovalAction,
  withoutDecisionButtons
} from "./approval-slack-dm-fns";

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() } }));

describe("withoutDecisionButtons", () => {
  it("should remove the decision buttons and keep the View in Infisical link", () => {
    // Setup
    const message: TSlackPayload = {
      text: "request",
      blocks: [{ type: "header", text: { type: "plain_text", text: "PAM Access Request" } }],
      attachments: [
        {
          color: "#1f6feb",
          blocks: [
            {
              type: "actions",
              block_id: SLACK_DECISION_BLOCK_ID,
              elements: [{ type: "button", text: { type: "plain_text", text: "Approve" }, value: "id" }]
            },
            {
              type: "actions",
              elements: [{ type: "button", text: { type: "plain_text", text: "View in Infisical" }, url: "https://x" }]
            }
          ]
        }
      ]
    };

    // Action
    const stripped = withoutDecisionButtons(message);

    // Assert
    expect(stripped.attachments?.[0].blocks).toEqual([message.attachments![0].blocks[1]]);
  });
});

describe("isActiveOrgMember", () => {
  const orgDALWith = ({ subOrgActive, rootActive }: { subOrgActive: boolean; rootActive: boolean | null }) =>
    ({
      findEffectiveOrgMembership: vi.fn(async ({ orgId }: { orgId: string }) => {
        if (orgId === "sub-org") return { isActive: subOrgActive };
        return rootActive === null ? null : { isActive: rootActive };
      }),
      findById: vi.fn(async (id: string) => (id === "sub-org" ? { id, rootOrgId: "root-org" } : { id, rootOrgId: id }))
    }) as unknown as Parameters<typeof isActiveOrgMember>[0];

  it("should accept an active member of a sub-org whose root membership is active", async () => {
    // Action
    const isActive = await isActiveOrgMember(orgDALWith({ subOrgActive: true, rootActive: true }), "user-1", "sub-org");

    // Assert
    expect(isActive).toBe(true);
  });

  it.each([
    ["a deactivated root membership", { subOrgActive: true, rootActive: false }],
    ["no root membership", { subOrgActive: true, rootActive: null }],
    ["a deactivated sub-org membership", { subOrgActive: false, rootActive: true }]
  ])("should refuse a sub-org member with %s", async (_, memberships) => {
    // Action
    const isActive = await isActiveOrgMember(orgDALWith(memberships), "user-1", "sub-org");

    // Assert
    expect(isActive).toBe(false);
  });
});

describe("sendApprovalSlackDirectMessages", () => {
  const ORG_ID = "org-1";
  const INTEGRATION_ID = "slack-integration-1";
  const directMessage = {
    workflowIntegrationId: INTEGRATION_ID,
    allowDecisions: true,
    message: { text: "PAM access request", blocks: [] } as TSlackPayload
  };
  const request = { id: "request-1", organizationId: ORG_ID } as TApprovalRequests;

  const setup = (users: { id: string; email: string | null; isEmailVerified: boolean }[]) => {
    const chatDeliveryService = new FakeChatDeliveryService();
    const created: Record<string, unknown>[] = [];
    let status = ApprovalRequestStatus.Pending;
    const kmsCore = new FakeKmsCore();
    const deps = {
      chatDeliveryService,
      approvalRequestSlackMessageDAL: {
        create: vi.fn(async (row: Record<string, unknown>) => {
          created.push(row);
          return row;
        }),
        findRequestStatus: vi.fn(async () => status)
      },
      orgDAL: {
        findEffectiveOrgMembership: vi.fn(async () => ({ isActive: true })),
        findById: vi.fn(async (id: string) => ({ id, rootOrgId: id }))
      },
      kmsDataKeyService: kmsCore.kmsDataKeyService,
      userDAL: { find: vi.fn(async () => users) }
    } as unknown as Parameters<typeof sendApprovalSlackDirectMessages>[1];
    const close = (next: ApprovalRequestStatus) => {
      status = next;
    };
    return { deps, chatDeliveryService, created, close };
  };

  const send = (deps: Parameters<typeof sendApprovalSlackDirectMessages>[1], recipients: string[], onClose = vi.fn()) =>
    sendApprovalSlackDirectMessages(
      { request, recipientUserIds: new Set(recipients), directMessage, requestCloseRewrite: onClose },
      deps
    );

  it("should DM each verified approver with decision buttons and store where each DM landed", async () => {
    // Setup
    const { deps, chatDeliveryService, created } = setup([
      { id: "user-1", email: "ada@example.com", isEmailVerified: true }
    ]);
    chatDeliveryService.addSlackMember("ada@example.com", "U-ada");

    // Action
    await send(deps, ["user-1"]);

    // Assert
    expect(chatDeliveryService.directMessages).toHaveLength(1);
    expect(JSON.stringify(chatDeliveryService.directMessages[0].message)).toContain(SlackApprovalAction.Approve);
    expect(created).toEqual([
      expect.objectContaining({
        orgId: ORG_ID,
        approvalRequestId: "request-1",
        userId: "user-1",
        workflowIntegrationId: INTEGRATION_ID,
        slackUserId: "U-ada",
        slackChannelId: "DU-ada",
        messageTs: expect.any(String) as string
      })
    ]);
  });

  it("should skip an approver whose Infisical email is not verified", async () => {
    // Setup
    const { deps, chatDeliveryService, created } = setup([
      { id: "user-1", email: "ada@example.com", isEmailVerified: false }
    ]);
    chatDeliveryService.addSlackMember("ada@example.com", "U-ada");

    // Action
    await send(deps, ["user-1"]);

    // Assert
    expect(chatDeliveryService.directMessages).toEqual([]);
    expect(created).toEqual([]);
  });

  it("should send nothing through an integration that needs reconnecting", async () => {
    // Setup
    const { deps, chatDeliveryService, created } = setup([
      { id: "user-1", email: "ada@example.com", isEmailVerified: true }
    ]);
    chatDeliveryService
      .addSlackMember("ada@example.com", "U-ada")
      .setSlackDirectMessageReadiness(SlackDirectMessageReadiness.NeedsReconnect);

    // Action
    await send(deps, ["user-1"]);

    // Assert
    expect(chatDeliveryService.directMessages).toEqual([]);
    expect(created).toEqual([]);
  });

  it("should keep going past an approver Slack refuses", async () => {
    // Setup
    const { deps, chatDeliveryService, created } = setup([
      { id: "user-1", email: "ada@example.com", isEmailVerified: true },
      { id: "user-2", email: "bob@example.com", isEmailVerified: true }
    ]);
    chatDeliveryService
      .addSlackMember("ada@example.com", "U-ada")
      .addSlackMember("bob@example.com", "U-bob")
      .refuse("DU-ada", { failure: ChatPostFailure.Other, providerError: "cannot_dm_bot" });

    // Action
    await send(deps, ["user-1", "user-2"]);

    // Assert
    expect(created.map((row) => row.userId)).toEqual(["user-2"]);
  });

  it("should stop and rewrite the sent DMs when the request closed while sending", async () => {
    // Setup
    const { deps, chatDeliveryService, close } = setup([
      { id: "user-1", email: "ada@example.com", isEmailVerified: true },
      { id: "user-2", email: "bob@example.com", isEmailVerified: true }
    ]);
    chatDeliveryService.addSlackMember("ada@example.com", "U-ada").addSlackMember("bob@example.com", "U-bob");
    const onClose = vi.fn();
    const sendDirectMessage = chatDeliveryService.sendSlackDirectMessage;
    chatDeliveryService.sendSlackDirectMessage = async (input) => {
      const result = await sendDirectMessage(input);
      close(ApprovalRequestStatus.Approved);
      return result;
    };

    // Action
    await send(deps, ["user-1", "user-2"], onClose);

    // Assert
    expect(chatDeliveryService.directMessages).toHaveLength(1);
    expect(onClose).toHaveBeenCalledOnce();
  });
});
