import { describe, expect, it, vi } from "vitest";

import { RuleViolationError } from "@app/domains/lib/errors";
import { ApprovalPolicyType, ApprovalRequestStatus } from "@app/domains/platform/approvals/ce/module";
import { ChatPostFailure } from "@app/domains/platform/workflow-integrations/ce/module";
import { FakeChatDeliveryService } from "@app/domains/platform/workflow-integrations/ce/testing/fake-chat-delivery-service";
import { FakeWorkflowIntegrationService } from "@app/domains/platform/workflow-integrations/ce/testing/fake-workflow-integration-service";
import {
  slackInstallation,
  slackIntegration
} from "@app/domains/platform/workflow-integrations/ce/testing/workflow-integration-fixture";
import { BadRequestError } from "@app/lib/errors";
import { LOG_UNSAFE_TEXT_MESSAGE } from "@app/lib/validator/log-safe-text";

import { SlackApprovalAction } from "./approval-slack-dm-fns";
import {
  approvalSlackInteractionServiceFactory,
  TApprovalSlackInteractionServiceDep
} from "./approval-slack-interaction-service";

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() } }));

const MESSAGE_ID = "11111111-1111-4111-8111-111111111111";

const arrange = ({
  isActiveMember = true,
  isBlocked = false,
  allowsSlackDecisions = true,
  requestStatus = ApprovalRequestStatus.Pending,
  approveError = undefined as Error | undefined
} = {}) => {
  const integration = slackIntegration({ orgId: "org-1", installation: slackInstallation({ teamId: "T1" }) });
  const chatDeliveryService = new FakeChatDeliveryService();
  const approveRequest = approveError
    ? vi.fn().mockRejectedValue(approveError)
    : vi.fn().mockResolvedValue({ request: { id: "request-1", projectId: "p", status: "approved" } });
  const rejectRequest = vi.fn().mockResolvedValue({ request: { id: "request-1", projectId: "p", status: "rejected" } });
  const deps = {
    approvalRequestSlackMessageDAL: {
      findById: vi.fn().mockResolvedValue({
        id: MESSAGE_ID,
        orgId: "org-1",
        approvalRequestId: "request-1",
        userId: "user-1",
        workflowIntegrationId: integration.id,
        slackUserId: "U1",
        slackChannelId: "D1"
      })
    },
    approvalReads: {
      findRequest: vi
        .fn()
        .mockResolvedValue({ id: "request-1", type: ApprovalPolicyType.PamAccess, status: requestStatus })
    },
    workflowIntegrationService: new FakeWorkflowIntegrationService().add(integration),
    chatDeliveryService,
    userDAL: { findById: vi.fn().mockResolvedValue({ id: "user-1", username: "alice", email: "alice@example.com" }) },
    orgDAL: {
      findEffectiveOrgMembership: vi.fn().mockResolvedValue(isActiveMember ? { isActive: true } : { isActive: false }),
      findById: vi.fn().mockResolvedValue({ id: "org-1", rootOrgId: "org-1" })
    },
    blocklistService: { findBlock: vi.fn().mockReturnValue(isBlocked ? { scope: "user", message: "Blocked" } : null) },
    actorContextService: {
      forPrincipal: vi.fn(async ({ principal }: { principal: unknown }) => ({ principal, org: { id: "org-1" } }))
    },
    approvalDecisionService: { approveRequest, rejectRequest },
    approvalAccessService: { buildAuditEvent: vi.fn().mockResolvedValue(null) },
    auditLogService: { createAuditLog: vi.fn() },
    findType: (type: string) =>
      type === ApprovalPolicyType.PamAccess
        ? { allowsSlackDecisions: vi.fn().mockResolvedValue(allowsSlackDecisions) }
        : undefined
  } as unknown as TApprovalSlackInteractionServiceDep;

  const replies = () => chatDeliveryService.ephemerals.map(({ text }) => text);
  return {
    service: approvalSlackInteractionServiceFactory(deps),
    approveRequest,
    rejectRequest,
    chatDeliveryService,
    replies
  };
};

const click = (action: SlackApprovalAction, { slackUserId = "U1", teamId = "T1" } = {}) =>
  `payload=${encodeURIComponent(
    JSON.stringify({
      type: "block_actions",
      user: { id: slackUserId },
      team: { id: teamId },
      trigger_id: "trigger",
      actions: [{ action_id: action, value: MESSAGE_ID }]
    })
  )}`;

const approveClick = (slackUserId = "U1") => click(SlackApprovalAction.Approve, { slackUserId });

const denySubmit = (reason: string) =>
  `payload=${encodeURIComponent(
    JSON.stringify({
      type: "view_submission",
      user: { id: "U1" },
      team: { id: "T1" },
      view: {
        callback_id: "approval_deny",
        private_metadata: MESSAGE_ID,
        state: { values: { reason: { value: { value: reason } } } }
      }
    })
  )}`;

describe("approvalSlackInteractionService.handle", () => {
  it("should approve as the approver the DM was sent to", async () => {
    // Setup
    const { service, approveRequest } = arrange();

    // Action
    await service.handle(approveClick());

    // Assert
    expect(approveRequest).toHaveBeenCalledWith(
      "request-1",
      {},
      expect.objectContaining({ id: "user-1" }),
      ApprovalPolicyType.PamAccess
    );
  });

  it("should ignore a click from a Slack user the DM was not sent to", async () => {
    // Setup
    const { service, approveRequest } = arrange();

    // Action
    await service.handle(approveClick("U2"));

    // Assert
    expect(approveRequest).not.toHaveBeenCalled();
  });

  it("should ignore a click from another Slack workspace", async () => {
    // Setup
    const { service, approveRequest } = arrange();

    // Action
    await service.handle(click(SlackApprovalAction.Approve, { teamId: "T-other" }));

    // Assert
    expect(approveRequest).not.toHaveBeenCalled();
  });

  it("should open the deny dialog in the approver's Slack", async () => {
    // Setup
    const { service, chatDeliveryService } = arrange();

    // Action
    await service.handle(click(SlackApprovalAction.Deny));

    // Assert
    expect(chatDeliveryService.modals).toEqual([
      expect.objectContaining({
        orgId: "org-1",
        triggerId: "trigger",
        view: expect.objectContaining({ callback_id: "approval_deny", private_metadata: MESSAGE_ID }) as unknown
      })
    ]);
  });

  it("should tell the approver when the deny dialog can't open", async () => {
    // Setup
    const { service, chatDeliveryService, replies } = arrange();
    chatDeliveryService.refuse("trigger", { failure: ChatPostFailure.Other, providerError: "expired_trigger_id" });

    // Action
    await service.handle(click(SlackApprovalAction.Deny));

    // Assert
    expect(replies()).toContain("Couldn't open the deny dialog. Use View in Infisical to deny this request.");
  });

  it.each([
    ["a deactivated member", { isActiveMember: false }, "can't review requests"],
    ["a blocked user", { isBlocked: true }, "can't review requests"],
    ["a folder with Slack decisions turned off", { allowsSlackDecisions: false }, "turned off"],
    ["a request that is already closed", { requestStatus: ApprovalRequestStatus.Approved }, "already approved"]
  ])("should refuse a click from %s and tell the approver why", async (_, setup, reply) => {
    // Setup
    const { service, approveRequest, replies } = arrange(setup);

    // Action
    await service.handle(approveClick());

    // Assert
    expect(approveRequest).not.toHaveBeenCalled();
    expect(replies().some((text) => text.includes(reply))).toBe(true);
  });
});

describe("approvalSlackInteractionService deny reason", () => {
  const unsafeReason = "Denied \u202eevil\u202c";

  it("should return a modal error for a reason with bidirectional characters", () => {
    // Setup
    const { service } = arrange();

    // Action
    const response = service.immediateResponse(denySubmit(unsafeReason));

    // Assert
    expect(response).toEqual({ response_action: "errors", errors: { reason: LOG_UNSAFE_TEXT_MESSAGE } });
  });

  it("should not reject the request when the reason is unsafe", async () => {
    // Setup
    const { service, rejectRequest } = arrange();

    // Action
    await service.handle(denySubmit(unsafeReason));

    // Assert
    expect(rejectRequest).not.toHaveBeenCalled();
  });

  it("should deny with a multi-line reason", async () => {
    // Setup
    const { service, rejectRequest } = arrange();

    // Action
    const response = service.immediateResponse(denySubmit("Use the replica\nnot the primary"));
    await service.handle(denySubmit("Use the replica\nnot the primary"));

    // Assert
    expect(response).toBeNull();
    expect(rejectRequest).toHaveBeenCalledWith(
      "request-1",
      { comment: "Use the replica\nnot the primary" },
      expect.objectContaining({ id: "user-1" }),
      ApprovalPolicyType.PamAccess
    );
  });
});

describe("approvalSlackInteractionService error replies", () => {
  it("should show the message of an error the approver can act on", async () => {
    // Setup
    const { service, replies } = arrange({ approveError: new BadRequestError({ message: "The account has moved" }) });

    // Action
    await service.handle(approveClick());

    // Assert
    expect(replies()).toContain("Couldn't approve this request. The account has moved");
  });

  it("should show the message of a refusal from Approvals", async () => {
    // Setup
    const { service, replies } = arrange({
      approveError: new RuleViolationError({ message: "Request is not pending" })
    });

    // Action
    await service.handle(approveClick());

    // Assert
    expect(replies()).toContain("Couldn't approve this request. Request is not pending");
  });

  it("should hide the message of an unexpected error", async () => {
    // Setup
    const { service, replies } = arrange({ approveError: new Error("connect ECONNREFUSED 10.0.0.5:5432") });

    // Action
    await service.handle(approveClick());

    // Assert
    expect(replies()).toContain("Couldn't approve this request. Something went wrong.");
  });
});
