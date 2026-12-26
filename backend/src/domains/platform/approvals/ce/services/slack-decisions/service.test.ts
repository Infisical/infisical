import { randomUUID } from "node:crypto";

import { RuleViolationError } from "@app/domains/lib/errors";
import type { TAuditLogEvent } from "@app/domains/platform/audit-log-core/ce/module";
import { ChatPostFailure } from "@app/domains/platform/workflow-integrations/ce/module";
import {
  slackInstallation,
  slackIntegration
} from "@app/domains/platform/workflow-integrations/ce/testing/workflow-integration-fixture";
// Legacy approval type hooks still throw the HTTP error classes.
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
  isMember = true,
  isBlocked = false,
  allowsSlackDecisions = true,
  reviewError = undefined as Error | undefined,
  requiredApprovals = 1
} = {}) => {
  const type = new FakeApprovalType();
  type.kind = "action";
  type.features.slack = { allowsDecisions: async () => allowsSlackDecisions };
  if (reviewError) {
    type.approvers.filterActiveApprovers = async () => {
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
  if (isMember) h.directory.addOrgMember(policy.organizationId, approverId, { isActive: isActiveMember });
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
  const denySubmit = (reason: string, { slackUserId = "U1" }: { slackUserId?: string } = {}) =>
    `payload=${encodeURIComponent(
      JSON.stringify({
        type: "view_submission",
        user: { id: slackUserId },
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

type TArranged = Awaited<ReturnType<typeof arrange>>;

describe("ApprovalSlackDecisionService.handle", () => {
  it("should approve as the approver the DM was sent to", async () => {
    // Setup
    const { service, click, statusOf, type, approverId, request } = await arrange();

    // Action
    await service.handle(click(SlackApprovalAction.Approve));

    // Assert
    expect(await statusOf()).toBe(ApprovalRequestStatus.Approved);
    expect(type.hooks("runAfterCommit")).toEqual([
      { hook: "runAfterCommit", requestId: request.id, actorId: approverId }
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
    // The port passes the type's event through as-is, so its shape doesn't matter here.
    const reviewEvent = (id: string) => ({ type: "review", metadata: { id } }) as unknown as TAuditLogEvent;
    type.messages.audit = async ({ request: decided }) => reviewEvent(decided.id);

    // Action
    await service.handle(click(SlackApprovalAction.Approve));

    // Assert
    expect(slackDecisionPorts.auditLogs).toEqual([
      {
        orgId: request.organizationId,
        projectId: request.projectId,
        user: { id: approverId, email: "ada@example.com", username: "ada@example.com" },
        event: reviewEvent(request.id)
      }
    ]);
  });

  it.each([
    ["a Slack user the DM was not sent to", { slackUserId: "U2" }],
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

  it.each([
    ["an approver with no membership in the org", { isMember: false }, () => {}],
    ["an approver whose org is blocked", {}, (h: TArranged) => h.blocked.add(h.request.organizationId)],
    [
      "a sub-org approver whose root org membership is inactive",
      {},
      (h: TArranged) => {
        const rootOrgId = randomUUID();
        h.organizations.setRoot(h.request.organizationId, rootOrgId).setRoot(rootOrgId, rootOrgId);
        h.directory.addOrgMember(rootOrgId, h.approverId, { isActive: false });
      }
    ],
    [
      "a sub-org approver whose root org is blocked",
      {},
      (h: TArranged) => {
        const rootOrgId = randomUUID();
        h.organizations.setRoot(h.request.organizationId, rootOrgId).setRoot(rootOrgId, rootOrgId);
        h.directory.addOrgMember(rootOrgId, h.approverId);
        h.blocked.add(rootOrgId);
      }
    ]
  ])("should refuse a click from %s", async (_, setup, prepare) => {
    // Setup
    const h = await arrange(setup);
    prepare(h);

    // Action
    await h.service.handle(h.click(SlackApprovalAction.Approve));

    // Assert
    expect(await h.statusOf()).toBe(ApprovalRequestStatus.Pending);
    expect(h.replies()).toEqual(["Your Infisical account can't review requests in this organization."]);
  });

  it("should not open the deny dialog for a click it refuses", async () => {
    // Setup
    const { service, click, chatDelivery, replies } = await arrange({ allowsSlackDecisions: false });

    // Action
    await service.handle(click(SlackApprovalAction.Deny));

    // Assert
    expect(chatDelivery.modals).toEqual([]);
    expect(replies()).toEqual([
      "Approving and denying from Slack is turned off for this request. Use View in Infisical to review it."
    ]);
  });

  it("should check Slack decisions again when the deny dialog is submitted", async () => {
    // Setup
    const { service, click, denySubmit, statusOf, chatDelivery, type, replies } = await arrange();
    await service.handle(click(SlackApprovalAction.Deny));
    type.features.slack = { allowsDecisions: async () => false };

    // Action
    await service.handle(denySubmit("Not now"));

    // Assert
    expect(chatDelivery.modals).toHaveLength(1);
    expect(await statusOf()).toBe(ApprovalRequestStatus.Pending);
    expect(replies()).toEqual([
      "Approving and denying from Slack is turned off for this request. Use View in Infisical to review it."
    ]);
  });

  it("should ignore a deny submitted by a Slack user the DM was not sent to", async () => {
    // Setup
    const { service, denySubmit, statusOf, replies } = await arrange();

    // Action
    await service.handle(denySubmit("Not now", { slackUserId: "U2" }));

    // Assert
    expect(await statusOf()).toBe(ApprovalRequestStatus.Pending);
    expect(replies()).toEqual([]);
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
    expect(type.hooks("onRejected")).toHaveLength(1);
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
