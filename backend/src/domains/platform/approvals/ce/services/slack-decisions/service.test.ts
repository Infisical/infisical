import { randomUUID } from "node:crypto";

import { RuleViolationError } from "@app/domains/lib/errors";
import { ChatPostFailure } from "@app/domains/platform/workflow-integrations/ce/module";
import {
  slackInstallation,
  slackIntegration
} from "@app/domains/platform/workflow-integrations/ce/testing/workflow-integration-fixture";
// The legacy approval types' hooks still throw the HTTP error classes.
// eslint-disable-next-line no-restricted-imports
import { BadRequestError } from "@app/lib/errors";
import { LOG_UNSAFE_TEXT_MESSAGE } from "@app/lib/validator/log-safe-text";

import { ApprovalSlackMessage } from "../../models/approval-slack-message";
import { ApprovalRequestStatus } from "../../models/enums";
import { step, userApprover } from "../../testing/approvals-fixture";
import { buildApprovals } from "../../testing/build-approvals";
import { FakeApprovalType } from "../../testing/fake-approval-type";
import { SlackApprovalAction } from "../helpers/slack-decision-blocks";

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() } }));

const arrange = async ({
  isActiveMember = true,
  isBlocked = false,
  allowsSlackDecisions = true,
  reviewError = undefined as Error | undefined,
  requiredApprovals = 1
} = {}) => {
  const type = new FakeApprovalType();
  type.allowsSlackDecisions = async () => allowsSlackDecisions;
  if (reviewError) {
    type.assertCanReview = async () => {
      throw reviewError;
    };
  }
  const h = buildApprovals({ types: [type] });
  const approverId = randomUUID();
  const otherApproverId = randomUUID();
  h.directory.addUser(approverId, "Ada");
  const policy = await h.seed.policy({
    steps: [step([userApprover(approverId), userApprover(otherApproverId)], requiredApprovals)]
  });
  h.directory.addOrgMember(policy.organizationId, approverId, { isActive: isActiveMember });
  if (isBlocked) h.blocked.add(approverId);
  const request = await h.seed.request(policy);
  const integration = slackIntegration({
    orgId: policy.organizationId,
    installation: slackInstallation({ teamId: "T1" })
  });
  h.workflowIntegrations.add(integration);
  const messageId = randomUUID();
  await h.stores.approvalSlackMessageStore.create(
    ApprovalSlackMessage.create({
      id: messageId,
      orgId: policy.organizationId,
      approvalRequestId: request.id,
      userId: approverId,
      workflowIntegrationId: integration.id,
      slackUserId: "U1",
      slackChannelId: "D1",
      messageTs: "1700000000.000100",
      encryptedMessage: Buffer.from("stored")
    })
  );

  const click = (
    action: SlackApprovalAction,
    {
      slackUserId = "U1",
      teamId = "T1",
      value = messageId
    }: { slackUserId?: string; teamId?: string; value?: string } = {}
  ) =>
    `payload=${encodeURIComponent(
      JSON.stringify({
        type: "block_actions",
        user: { id: slackUserId },
        team: { id: teamId },
        trigger_id: "trigger",
        actions: [{ action_id: action, value }]
      })
    )}`;
  const denySubmit = (reason: string) =>
    `payload=${encodeURIComponent(
      JSON.stringify({
        type: "view_submission",
        user: { id: "U1" },
        team: { id: "T1" },
        view: {
          callback_id: "approval_deny",
          private_metadata: messageId,
          state: { values: { reason: { value: { value: reason } } } }
        }
      })
    )}`;
  const statusOf = async () => (await h.stores.approvalRequestStore.findById(request.id))?.status;

  return {
    ...h,
    type,
    approverId,
    request,
    messageId,
    service: h.module.approvalSlackDecisionService,
    click,
    denySubmit,
    statusOf,
    replies: () => h.chatDelivery.ephemerals.map(({ text }) => text)
  };
};

describe("ApprovalSlackDecisionService.handle", () => {
  it("should approve as the approver the DM was sent to", async () => {
    // Setup
    const { service, click, statusOf, type, approverId, request } = await arrange();

    // Action
    await service.handle(click(SlackApprovalAction.Approve));

    // Assert
    expect(await statusOf()).toBe(ApprovalRequestStatus.Approved);
    expect(type.hooks("postApprovalRoutine")).toEqual([
      { hook: "postApprovalRoutine", requestId: request.id, actorId: approverId }
    ]);
  });

  it("should tell the approver when the request still needs others", async () => {
    // Setup
    const { service, click, statusOf, replies } = await arrange({ requiredApprovals: 2 });

    // Action
    await service.handle(click(SlackApprovalAction.Approve));

    // Assert
    expect(await statusOf()).toBe(ApprovalRequestStatus.Pending);
    expect(replies()).toEqual(["You approved this request. It still needs approval from others."]);
  });

  it("should record the review through the Slack audit log port", async () => {
    // Setup
    const { service, click, type, slackDecisionPorts, approverId, request } = await arrange();
    type.buildAuditEvent = async ({ request: decided }) => ({ type: "review", metadata: { id: decided.id } });

    // Action
    await service.handle(click(SlackApprovalAction.Approve));

    // Assert
    expect(slackDecisionPorts.auditLogs).toEqual([
      {
        orgId: request.organizationId,
        projectId: request.projectId,
        user: { id: approverId, email: "ada@example.com", username: "ada@example.com" },
        event: { type: "review", metadata: { id: request.id } }
      }
    ]);
  });

  it.each([SlackApprovalAction.Approve, SlackApprovalAction.Deny])(
    "should tell a Slack user the DM was not sent to that they can't act on it when they click %s",
    async (action) => {
      // Setup
      const { service, click, statusOf, chatDelivery } = await arrange();

      // Action
      await service.handle(click(action, { slackUserId: "U2" }));

      // Assert
      expect(await statusOf()).toBe(ApprovalRequestStatus.Pending);
      expect(chatDelivery.modals).toEqual([]);
      expect(chatDelivery.ephemerals).toEqual([
        expect.objectContaining({
          channelId: "D1",
          slackUserId: "U2",
          text: "This approval request was sent to another approver, so you can't approve or deny it from this message."
        })
      ]);
    }
  );

  it.each([
    ["another Slack workspace", { teamId: "T-other" }],
    ["a value that is not a DM id", { value: "not-a-uuid" }]
  ])("should ignore a click from %s", async (_, overrides) => {
    // Setup
    const { service, click, statusOf, replies } = await arrange();

    // Action
    await service.handle(click(SlackApprovalAction.Approve, overrides));

    // Assert
    expect(await statusOf()).toBe(ApprovalRequestStatus.Pending);
    expect(replies()).toEqual([]);
  });

  it("should open the deny dialog in the approver's Slack", async () => {
    // Setup
    const { service, click, chatDelivery, messageId, request } = await arrange();

    // Action
    await service.handle(click(SlackApprovalAction.Deny));

    // Assert
    expect(chatDelivery.modals).toEqual([
      expect.objectContaining({
        orgId: request.organizationId,
        triggerId: "trigger",
        view: expect.objectContaining({ callback_id: "approval_deny", private_metadata: messageId }) as unknown
      })
    ]);
  });

  it("should tell the approver when the deny dialog can't open", async () => {
    // Setup
    const { service, click, chatDelivery, replies } = await arrange();
    chatDelivery.refuse("trigger", { failure: ChatPostFailure.Other, providerError: "expired_trigger_id" });

    // Action
    await service.handle(click(SlackApprovalAction.Deny));

    // Assert
    expect(replies()).toContain("Couldn't open the deny dialog. Use View in Infisical to deny this request.");
  });

  it.each([
    [
      "a deactivated member",
      { isActiveMember: false },
      "Your Infisical account can't review requests in this organization."
    ],
    ["a blocked user", { isBlocked: true }, "Your Infisical account can't review requests in this organization."],
    [
      "a request with Slack decisions turned off",
      { allowsSlackDecisions: false },
      "Approving and denying from Slack is turned off for this request. Use View in Infisical to review it."
    ]
  ])("should refuse a click from %s and tell the approver why", async (_, setup, reply) => {
    // Setup
    const { service, click, statusOf, replies } = await arrange(setup);

    // Action
    await service.handle(click(SlackApprovalAction.Approve));

    // Assert
    expect(await statusOf()).toBe(ApprovalRequestStatus.Pending);
    expect(replies()).toEqual([reply]);
  });

  it("should refuse a click on a request that is already closed", async () => {
    // Setup
    const { service, click, replies, stores, request } = await arrange();
    await stores.approvalRequestStore.closePending({ ids: [request.id] }, ApprovalRequestStatus.Cancelled);

    // Action
    await service.handle(click(SlackApprovalAction.Approve));

    // Assert
    expect(replies()).toEqual(["This request is already cancelled."]);
  });
});

describe("ApprovalSlackDecisionService deny reason", () => {
  const unsafeReason = "Denied \u202eevil\u202c";

  it("should return a modal error for a reason with bidirectional characters", async () => {
    // Setup
    const { service, denySubmit } = await arrange();

    // Action
    const response = service.immediateResponse(denySubmit(unsafeReason));

    // Assert
    expect(response).toEqual({ response_action: "errors", errors: { reason: LOG_UNSAFE_TEXT_MESSAGE } });
  });

  it("should not reject the request when the reason is unsafe", async () => {
    // Setup
    const { service, denySubmit, statusOf } = await arrange();

    // Action
    await service.handle(denySubmit(unsafeReason));

    // Assert
    expect(await statusOf()).toBe(ApprovalRequestStatus.Pending);
  });

  it("should deny with a multi-line reason", async () => {
    // Setup
    const { service, denySubmit, statusOf, type } = await arrange();

    // Action
    const response = service.immediateResponse(denySubmit("Use the replica\nnot the primary"));
    await service.handle(denySubmit("Use the replica\nnot the primary"));

    // Assert
    expect(response).toBeNull();
    expect(await statusOf()).toBe(ApprovalRequestStatus.Rejected);
    expect(type.hooks("postRejectionRoutine")).toHaveLength(1);
  });
});

describe("ApprovalSlackDecisionService error replies", () => {
  it.each([
    [
      "an error the approver can act on",
      new BadRequestError({ message: "The account has moved" }),
      "The account has moved"
    ],
    [
      "a refusal from Approvals",
      new RuleViolationError({ message: "Request is not pending" }),
      "Request is not pending"
    ],
    ["an unexpected error", new Error("connect ECONNREFUSED 10.0.0.5:5432"), "Something went wrong."]
  ])("should reply with the right reason for %s", async (_, reviewError, reason) => {
    // Setup
    const { service, click, replies } = await arrange({ reviewError });

    // Action
    await service.handle(click(SlackApprovalAction.Approve));

    // Assert
    expect(replies()).toContain(`Couldn't approve this request. ${reason}`);
  });
});
