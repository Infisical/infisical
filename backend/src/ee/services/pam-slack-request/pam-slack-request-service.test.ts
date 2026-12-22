import { describe, expect, test, vi } from "vitest";

import { ApprovalRequestStatus } from "@app/services/approval-policy/approval-policy-enums";

import { pamSlackRequestServiceFactory, TPamSlackRequestServiceDep } from "./pam-slack-request-service";
import { PAM_SLACK_REQUEST_CALLBACK_ID, PamSlackAction } from "./pam-slack-request-views";

const ORG_ID = "6f9619ff-8b86-4011-b42d-00c04fc964ff";
const INTEGRATION_ID = "7c9e6679-7425-40de-944b-e07fc1f90ae7";
const USER_ID = "a3bb189e-8bf9-4888-9912-ace4e6543002";
const ACCOUNT_ID = "c56a4180-65aa-42ec-a945-5fd21dec0538";
const CARD_ID = "e4eaaaf2-d142-11e1-b3e4-080027620cdd";
const REQUEST_ID = "f47ac10b-58cc-4372-a567-0e02b2c3d479";
const TEAM_ID = "T1";
const SLACK_USER = "U1";

const state = { orgId: ORG_ID, integrationId: INTEGRATION_ID, slackUserId: SLACK_USER, userId: USER_ID };

const form = (payload: unknown) => new URLSearchParams({ payload: JSON.stringify(payload) }).toString();

const submission = (slackUserId = SLACK_USER, duration = "1h", picked: string | null = ACCOUNT_ID) =>
  form({
    type: "view_submission",
    user: { id: slackUserId },
    team: { id: TEAM_ID },
    view: {
      id: "V1",
      callback_id: PAM_SLACK_REQUEST_CALLBACK_ID,
      private_metadata: JSON.stringify({ ...state, accountId: ACCOUNT_ID }),
      state: {
        values: {
          account: { [PamSlackAction.Account]: { selected_option: picked ? { value: picked } : null } },
          duration: { value: { selected_option: { value: duration } } }
        }
      }
    }
  });

const suggestion = (slackUserId = SLACK_USER) =>
  form({
    type: "block_suggestion",
    user: { id: slackUserId },
    team: { id: TEAM_ID },
    action_id: PamSlackAction.Account,
    value: "",
    view: { id: "V1", callback_id: PAM_SLACK_REQUEST_CALLBACK_ID, private_metadata: JSON.stringify(state) }
  });

const cancelClick = (slackUserId: string) =>
  form({
    type: "block_actions",
    user: { id: slackUserId },
    team: { id: TEAM_ID },
    trigger_id: "trigger",
    actions: [{ action_id: PamSlackAction.Cancel, value: CARD_ID }]
  });

const build = ({
  instanceEnabled = true,
  integrationEnabled = true,
  requestStatus = ApprovalRequestStatus.Approved,
  replyStatus = "sent",
  duration = "1h"
}: {
  duration?: string;
  instanceEnabled?: boolean;
  integrationEnabled?: boolean;
  requestStatus?: ApprovalRequestStatus;
  replyStatus?: "sent" | "refused";
} = {}) => {
  const card = {
    id: CARD_ID,
    orgId: ORG_ID,
    approvalRequestId: REQUEST_ID,
    userId: USER_ID,
    workflowIntegrationId: INTEGRATION_ID,
    slackUserId: SLACK_USER,
    slackChannelId: "D1",
    messageTs: "1.1"
  };
  const user = { id: USER_ID, username: "riley", email: "riley@example.com", isEmailVerified: true, isGhost: false };
  const request = {
    id: REQUEST_ID,
    projectId: "project",
    status: requestStatus,
    requestData: { requestData: { accountId: ACCOUNT_ID, duration } }
  };

  const deps = {
    pamAccessRequestSlackMessageDAL: {
      findById: vi.fn(async () => card),
      findByRequestIds: vi.fn(async () => [card]),
      claimNotifiedStatus: vi.fn(async () => true),
      releaseNotifiedStatus: vi.fn(async () => {}),
      create: vi.fn()
    },
    approvalRequestDAL: {
      findById: vi.fn(async () => request),
      findStepsByRequestId: vi.fn(async () => [
        {
          approvals: [
            { approverUserId: "approver-a", decision: "approved", comment: "first", createdAt: new Date(1) },
            { approverUserId: "approver-b", decision: "approved", comment: "second", createdAt: new Date(2) }
          ]
        }
      ]),
      transaction: vi.fn(async (fn: (tx: unknown) => unknown) => fn({}))
    },
    approvalRequestGrantsDAL: { findOne: vi.fn(async () => null) },
    instanceConfigService: { getSettings: vi.fn(async () => ({ slackCommandsEnabled: instanceEnabled })) },
    workflowIntegrationService: {
      findInOrg: vi.fn(async () => ({
        slackInstallation: () => ({ slashCommandsEnabled: integrationEnabled, teamId: TEAM_ID })
      }))
    },
    chatDeliveryService: {
      openSlackModal: vi.fn(),
      updateSlackModal: vi.fn(async () => ({})),
      findSlackUserEmail: vi.fn(),
      sendSlackDirectMessageToUser: vi.fn(async () =>
        replyStatus === "sent"
          ? { status: "sent", message: { channelId: "D1", messageId: "1.2" } }
          : { status: "refused", refusal: { failure: "rate-limited" } }
      ),
      update: vi.fn(async () => ({ updated: true }))
    },
    userDAL: {
      find: vi.fn(async () => [user]),
      findById: vi.fn(async (id: string) => (id === USER_ID ? user : { id, firstName: id, lastName: "", username: id }))
    },
    orgDAL: {
      findEffectiveOrgMembership: vi.fn(async () => ({ status: "accepted", isActive: true })),
      findById: vi.fn(async () => ({ id: ORG_ID, rootOrgId: null }))
    },
    blocklistService: { findBlock: vi.fn(() => null) },
    actorContextService: { forPrincipal: vi.fn(async () => ({ principal: { id: USER_ID }, org: { id: ORG_ID } })) },
    pamProjectResolver: { resolve: vi.fn(async () => "project") },
    pamAccountService: { listAccessible: vi.fn(async () => ({ accounts: [], totalCount: 0 })) },
    pamAccountDAL: {
      findByIdWithDetails: vi.fn(async () => ({
        id: ACCOUNT_ID,
        name: "prod-db",
        folderName: "db",
        accountType: "postgres"
      }))
    },
    pamAccessRequestService: {
      createRequest: vi.fn(),
      getAccountApprovers: vi.fn()
    },
    approvalPolicyService: { cancelRequest: vi.fn(), buildAuditEvent: vi.fn() },
    auditLogService: { createAuditLog: vi.fn() },
    telemetryService: { sendPostHogEvents: vi.fn(async () => {}) },
    siteUrl: "https://app.example.com"
  };

  return {
    deps,
    service: pamSlackRequestServiceFactory(deps as unknown as TPamSlackRequestServiceDep)
  };
};

describe("pamSlackRequestService", () => {
  test("a submission from another Slack user closes the modal without creating a request", async () => {
    const { service, deps } = build();
    const response = await service.interactionHandler.immediateResponse?.(submission("U2"));
    expect(response).toEqual({ response_action: "clear" });
    expect(deps.pamAccessRequestService.createRequest).not.toHaveBeenCalled();
  });

  test.each(["", "forever"])("a submission with duration %j asks for one and creates nothing", async (duration) => {
    const { service, deps } = build();
    const response = await service.interactionHandler.immediateResponse?.(submission(SLACK_USER, duration));
    expect(response).toEqual({ response_action: "errors", errors: { duration: "Pick a duration." } });
    expect(deps.pamAccessRequestService.createRequest).not.toHaveBeenCalled();
  });

  test("a submission while another account is still loading asks to submit again", async () => {
    const { service, deps } = build();
    const response = await service.interactionHandler.immediateResponse?.(
      submission(SLACK_USER, "1h", "00000000-0000-4000-8000-00000000abcd")
    );
    expect(response).toEqual({
      response_action: "errors",
      errors: { duration: "The account you picked is still loading. Submit again." }
    });
    expect(deps.pamAccessRequestService.createRequest).not.toHaveBeenCalled();
  });

  test("a submission with the account cleared asks for one and creates nothing", async () => {
    const { service, deps } = build();
    const response = await service.interactionHandler.immediateResponse?.(submission(SLACK_USER, "1h", null));
    expect(response).toEqual({ response_action: "errors", errors: { duration: "Pick an account." } });
    expect(deps.pamAccessRequestService.createRequest).not.toHaveBeenCalled();
  });

  test.each([
    ["the instance switch", { instanceEnabled: false }, "this Infisical instance"],
    ["the integration switch", { integrationEnabled: false }, "this workspace"]
  ])("a submission after %s is turned off creates nothing", async (_name, options, expected) => {
    const { service, deps } = build(options);
    const response = await service.interactionHandler.immediateResponse?.(submission());
    expect(JSON.stringify(response)).toContain(expected);
    expect(deps.pamAccessRequestService.createRequest).not.toHaveBeenCalled();
  });

  test("account options are empty for another Slack user", async () => {
    const { service, deps } = build();
    expect(await service.interactionHandler.immediateResponse?.(suggestion("U2"))).toEqual({ options: [] });
    expect(deps.pamAccountService.listAccessible).not.toHaveBeenCalled();
  });

  test("account options are empty when the instance switch is off", async () => {
    const { service, deps } = build({ instanceEnabled: false });
    expect(await service.interactionHandler.immediateResponse?.(suggestion())).toEqual({ options: [] });
    expect(deps.pamAccountService.listAccessible).not.toHaveBeenCalled();
  });

  test("account options are empty for a member outside PAM", async () => {
    const { service, deps } = build();
    const { ForbiddenRequestError } = await import("@app/lib/errors");
    deps.pamAccountService.listAccessible.mockRejectedValueOnce(new ForbiddenRequestError({ message: "no" }));
    expect(await service.interactionHandler.immediateResponse?.(suggestion())).toEqual({ options: [] });
  });

  test("another Slack user can't cancel the card", async () => {
    const { service, deps } = build();
    await service.interactionHandler.handle(cancelClick("U2"));
    expect(deps.approvalPolicyService.cancelRequest).not.toHaveBeenCalled();
  });

  test("names the newest approver on an approved card", async () => {
    const { service, deps } = build();
    expect(await service.syncCards(ORG_ID, [REQUEST_ID])).toEqual([]);
    expect(JSON.stringify(deps.chatDeliveryService.update.mock.calls[0])).toContain("Approved by approver-b:");
  });

  test.each([
    ["1h", "1 hour"],
    ["45m", "45 minutes"]
  ])("shows a %s duration as %j on the card", async (duration, expected) => {
    const { service, deps } = build({ duration });
    await service.syncCards(ORG_ID, [REQUEST_ID]);
    expect(JSON.stringify(deps.chatDeliveryService.update.mock.calls[0])).toContain(expected);
  });

  test("takes the access end time from the request's own active grant", async () => {
    const { service, deps } = build();
    const expiresAt = new Date("2030-01-02T03:04:05Z");
    const until = `<!date^${expiresAt.getTime() / 1000}^`;
    deps.approvalRequestGrantsDAL.findOne.mockResolvedValue({ status: "active", expiresAt } as never);
    await service.syncCards(ORG_ID, [REQUEST_ID]);
    expect(JSON.stringify(deps.chatDeliveryService.update.mock.lastCall)).toContain(until);

    deps.approvalRequestGrantsDAL.findOne.mockResolvedValue({ status: "revoked", expiresAt } as never);
    await service.syncCards(ORG_ID, [REQUEST_ID]);
    expect(JSON.stringify(deps.chatDeliveryService.update.mock.lastCall)).not.toContain(until);
  });

  test("gives the thread reply claim back when the reply fails, so a retry sends it", async () => {
    const { service, deps } = build({ replyStatus: "refused" });
    const errors = await service.syncCards(ORG_ID, [REQUEST_ID]);
    expect(errors).toHaveLength(1);
    expect(deps.pamAccessRequestSlackMessageDAL.releaseNotifiedStatus).toHaveBeenCalledWith(CARD_ID, "approved");
  });

  test("leaves the card alone once the requester is no longer an active member", async () => {
    const { service, deps } = build();
    deps.orgDAL.findEffectiveOrgMembership.mockResolvedValue({ status: "accepted", isActive: false });
    expect(await service.syncCards(ORG_ID, [REQUEST_ID])).toEqual([]);
    expect(deps.chatDeliveryService.update).not.toHaveBeenCalled();
    expect(deps.chatDeliveryService.sendSlackDirectMessageToUser).not.toHaveBeenCalled();
  });

  test("gives the thread reply claim back when sending throws", async () => {
    const { service, deps } = build();
    deps.chatDeliveryService.sendSlackDirectMessageToUser.mockRejectedValueOnce(new Error("decrypt failed"));
    await expect(service.syncCards(ORG_ID, [REQUEST_ID])).resolves.toHaveLength(1);
    expect(deps.pamAccessRequestSlackMessageDAL.releaseNotifiedStatus).toHaveBeenCalledWith(CARD_ID, "approved");
  });

  test("syncs again when the request changed while the card was being updated", async () => {
    const { service, deps } = build({ requestStatus: ApprovalRequestStatus.Pending });
    const pending = await deps.approvalRequestDAL.findById();
    deps.approvalRequestDAL.findById
      .mockResolvedValueOnce(pending)
      .mockResolvedValue({ ...pending, status: ApprovalRequestStatus.Approved });
    await service.syncCards(ORG_ID, [REQUEST_ID]);
    expect(deps.chatDeliveryService.update).toHaveBeenCalledTimes(2);
  });

  test("a card's Cancel does nothing once slash commands are turned off", async () => {
    const { service, deps } = build({ integrationEnabled: false });
    await service.interactionHandler.handle(cancelClick(SLACK_USER));
    expect(deps.approvalPolicyService.cancelRequest).not.toHaveBeenCalled();
  });

  test("sends no thread reply once the status was already claimed", async () => {
    const { service, deps } = build();
    deps.pamAccessRequestSlackMessageDAL.claimNotifiedStatus.mockResolvedValueOnce(false);
    await service.syncCards(ORG_ID, [REQUEST_ID]);
    expect(deps.chatDeliveryService.sendSlackDirectMessageToUser).not.toHaveBeenCalled();
  });
});
