import crypto from "node:crypto";

import { describe, expect, it, vi } from "vitest";

import { BadRequestError } from "@app/lib/errors";
import { LOG_UNSAFE_TEXT_MESSAGE } from "@app/lib/validator/log-safe-text";

import { ApprovalPolicyType, ApprovalRequestStatus } from "../approval-policy-enums";
import { SlackApprovalAction } from "./approval-slack-dm-fns";
import {
  approvalSlackInteractionServiceFactory,
  TApprovalSlackInteractionServiceDep
} from "./approval-slack-interaction-service";

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() } }));

const postEphemeral = vi.fn();
vi.mock("@app/services/alert/channels/alert-channel-slack-app-fns", () => ({
  createSlackAppClient: vi.fn(async () => ({ chat: { postEphemeral }, views: { open: vi.fn() } }))
}));

const SIGNING_SECRET = "test-signing-secret";
const MESSAGE_ID = "11111111-1111-4111-8111-111111111111";

const sign = (body: string, timestamp: number, secret = SIGNING_SECRET) =>
  `v0=${crypto.createHmac("sha256", secret).update(`v0:${timestamp}:${body}`).digest("hex")}`;

const arrange = ({
  signingSecret = SIGNING_SECRET,
  isActiveMember = true,
  isBlocked = false,
  allowsSlackDecisions = true,
  requestStatus = ApprovalRequestStatus.Pending,
  approveError = undefined as Error | undefined
} = {}) => {
  postEphemeral.mockReset();
  const approveRequest = approveError
    ? vi.fn().mockRejectedValue(approveError)
    : vi.fn().mockResolvedValue({ request: { id: "request-1", projectId: "p", status: "approved" } });
  const rejectRequest = vi.fn().mockResolvedValue({ request: { id: "request-1", projectId: "p", status: "rejected" } });
  const deps = {
    instanceConfigService: { getSlackCredentials: vi.fn().mockResolvedValue({ signingSecret }) },
    approvalRequestSlackMessageDAL: {
      findById: vi.fn().mockResolvedValue({
        id: MESSAGE_ID,
        orgId: "org-1",
        approvalRequestId: "request-1",
        userId: "user-1",
        workflowIntegrationId: "integration-1",
        slackUserId: "U1",
        slackChannelId: "D1"
      })
    },
    approvalRequestDAL: {
      findById: vi
        .fn()
        .mockResolvedValue({ id: "request-1", type: ApprovalPolicyType.PamAccess, status: requestStatus })
    },
    slackIntegrationDAL: {
      findByIdWithWorkflowIntegrationDetails: vi.fn().mockResolvedValue({ orgId: "org-1", teamId: "T1" })
    },
    kmsDataKeyService: { createCipherPairWithDataKey: vi.fn() },
    userDAL: { findById: vi.fn().mockResolvedValue({ id: "user-1", username: "alice", email: "alice@example.com" }) },
    orgDAL: {
      findEffectiveOrgMembership: vi.fn().mockResolvedValue(isActiveMember ? { isActive: true } : { isActive: false }),
      findById: vi.fn().mockResolvedValue({ id: "org-1", rootOrgId: "org-1" })
    },
    blocklistService: { findBlock: vi.fn().mockReturnValue(isBlocked ? { scope: "user", message: "Blocked" } : null) },
    actorContextService: {
      forPrincipal: vi.fn(async ({ principal }: { principal: unknown }) => ({ principal, org: { id: "org-1" } }))
    },
    approvalPolicyService: { approveRequest, rejectRequest, buildAuditEvent: vi.fn().mockResolvedValue(null) },
    auditLogService: { createAuditLog: vi.fn() },
    resources: {
      [ApprovalPolicyType.PamAccess]: { allowsSlackDecisions: vi.fn().mockResolvedValue(allowsSlackDecisions) }
    }
  } as unknown as TApprovalSlackInteractionServiceDep;

  return { service: approvalSlackInteractionServiceFactory(deps), approveRequest, rejectRequest };
};

const approveClick = (slackUserId = "U1") =>
  `payload=${encodeURIComponent(
    JSON.stringify({
      type: "block_actions",
      user: { id: slackUserId },
      team: { id: "T1" },
      trigger_id: "trigger",
      actions: [{ action_id: SlackApprovalAction.Approve, value: MESSAGE_ID }]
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
        private_metadata: MESSAGE_ID,
        state: { values: { reason: { value: { value: reason } } } }
      }
    })
  )}`;

describe("approvalSlackInteractionService.isSignatureValid", () => {
  const now = Math.floor(Date.now() / 1000);

  it("should accept a request signed with the instance's signing secret", async () => {
    // Setup
    const { service } = arrange();

    // Action
    const isValid = await service.isSignatureValid({
      rawBody: "payload=x",
      timestamp: String(now),
      signature: sign("payload=x", now)
    });

    // Assert
    expect(isValid).toBe(true);
  });

  it.each([
    ["another secret", { timestamp: now, secret: "another-signing-secret" }],
    ["a timestamp older than five minutes", { timestamp: now - 600, secret: SIGNING_SECRET }]
  ])("should refuse a request signed with %s", async (_, { timestamp, secret }) => {
    // Setup
    const { service } = arrange();

    // Action
    const isValid = await service.isSignatureValid({
      rawBody: "payload=x",
      timestamp: String(timestamp),
      signature: sign("payload=x", timestamp, secret)
    });

    // Assert
    expect(isValid).toBe(false);
  });

  it("should refuse every request when the instance has no signing secret", async () => {
    // Setup
    const { service } = arrange({ signingSecret: "" });

    // Action
    const isValid = await service.isSignatureValid({
      rawBody: "payload=x",
      timestamp: String(now),
      signature: sign("payload=x", now, "")
    });

    // Assert
    expect(isValid).toBe(false);
  });
});

describe("approvalSlackInteractionService.handleInteraction", () => {
  it("should approve as the approver the DM was sent to", async () => {
    // Setup
    const { service, approveRequest } = arrange();

    // Action
    await service.handleInteraction(approveClick());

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
    await service.handleInteraction(approveClick("U2"));

    // Assert
    expect(approveRequest).not.toHaveBeenCalled();
  });

  it.each([
    ["a deactivated member", { isActiveMember: false }, "can't review requests"],
    ["a blocked user", { isBlocked: true }, "can't review requests"],
    ["a folder with Slack decisions turned off", { allowsSlackDecisions: false }, "turned off"],
    ["a request that is already closed", { requestStatus: ApprovalRequestStatus.Approved }, "already approved"]
  ])("should refuse a click from %s and tell the approver why", async (_, setup, reply) => {
    // Setup
    const { service, approveRequest } = arrange(setup);

    // Action
    await service.handleInteraction(approveClick());

    // Assert
    expect(approveRequest).not.toHaveBeenCalled();
    const replies = postEphemeral.mock.calls.map(([args]) => (args as { text: string }).text);
    expect(replies.some((text) => text.includes(reply))).toBe(true);
  });
});

describe("approvalSlackInteractionService deny reason", () => {
  const unsafeReason = "Denied \u202eevil\u202c";

  it("should return a modal error for a reason with bidirectional characters", () => {
    // Setup
    const { service } = arrange();

    // Action
    const response = service.getImmediateResponse(denySubmit(unsafeReason));

    // Assert
    expect(response).toEqual({ response_action: "errors", errors: { reason: LOG_UNSAFE_TEXT_MESSAGE } });
  });

  it("should not reject the request when the reason is unsafe", async () => {
    // Setup
    const { service, rejectRequest } = arrange();

    // Action
    await service.handleInteraction(denySubmit(unsafeReason));

    // Assert
    expect(rejectRequest).not.toHaveBeenCalled();
  });

  it("should deny with a multi-line reason", async () => {
    // Setup
    const { service, rejectRequest } = arrange();

    // Action
    const response = service.getImmediateResponse(denySubmit("Use the replica\nnot the primary"));
    await service.handleInteraction(denySubmit("Use the replica\nnot the primary"));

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
  const replies = () => postEphemeral.mock.calls.map(([args]) => (args as { text: string }).text);

  it("should show the message of an error the approver can act on", async () => {
    // Setup
    const { service } = arrange({ approveError: new BadRequestError({ message: "The account has moved" }) });

    // Action
    await service.handleInteraction(approveClick());

    // Assert
    expect(replies()).toContain("Couldn't approve this request. The account has moved");
  });

  it("should hide the message of an unexpected error", async () => {
    // Setup
    const { service } = arrange({ approveError: new Error("connect ECONNREFUSED 10.0.0.5:5432") });

    // Action
    await service.handleInteraction(approveClick());

    // Assert
    expect(replies()).toContain("Couldn't approve this request. Something went wrong.");
  });
});
