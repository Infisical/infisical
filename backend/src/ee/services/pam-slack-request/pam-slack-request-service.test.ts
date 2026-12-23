import { describe, expect, test, vi } from "vitest";

import { ApprovalRequestStatus } from "@app/domains/platform/approvals/ce/module";
import { ForbiddenRequestError } from "@app/lib/errors";

import { pamSlackRequestServiceFactory, TPamSlackRequestServiceDep } from "./pam-slack-request-service";
import { PAM_SLACK_REQUEST_CALLBACK_ID, PamSlackAction } from "./pam-slack-request-views";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}));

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

const cardClick = (actionId: PamSlackAction, slackUserId = SLACK_USER, teamId = TEAM_ID) =>
  form({
    type: "block_actions",
    user: { id: slackUserId },
    team: { id: teamId },
    trigger_id: "trigger",
    actions: [{ action_id: actionId, value: CARD_ID }]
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
    requestData: { requestData: { accountId: ACCOUNT_ID, duration } },
    steps: [
      {
        approvals: [
          { approverUserId: "approver-a", decision: "approved", comment: "first", createdAt: new Date(1) },
          { approverUserId: "approver-b", decision: "approved", comment: "second", createdAt: new Date(2) }
        ]
      }
    ]
  };

  const deps = {
    pamAccessRequestSlackMessageDAL: {
      findById: vi.fn(async () => card),
      findByRequestIds: vi.fn(async () => [card]),
      claimNotifiedStatus: vi.fn(async () => true),
      releaseNotifiedStatus: vi.fn(async () => {}),
      create: vi.fn()
    },
    approvalReads: {
      findRequest: vi.fn(async () => request),
      listGrantsByRequestIds: vi.fn(async () => [])
    },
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
      findById: vi.fn(async () => ({ id: ORG_ID, rootOrgId: null }))
    },
    membershipService: { findEffectiveOrgMembership: vi.fn(async () => ({ status: "accepted", isActive: true })) },
    organizationsService: { findRootOrgId: vi.fn(async (orgId: string) => orgId) },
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
    approvalRequestService: { cancelRequest: vi.fn() },
    approvalAccessService: { buildAuditEvent: vi.fn() },
    auditLogService: { createAuditLog: vi.fn() },
    telemetryService: { sendPostHogEvents: vi.fn(async () => {}) },
    siteUrl: "https://app.example.com"
  };

  return {
    deps,
    service: pamSlackRequestServiceFactory(deps as unknown as TPamSlackRequestServiceDep)
  };
};

const OTHER_ORG_ID = "1b4e28ba-2fa1-41d2-883f-0016d3cca427";
const OTHER_INTEGRATION_ID = "2c5ea4c0-4067-41e9-8bad-9b1deb4d3b7d";
const FIRST = { orgId: ORG_ID, integrationId: INTEGRATION_ID };
const SECOND = { orgId: OTHER_ORG_ID, integrationId: OTHER_INTEGRATION_ID };

const buildCommand = ({ memberOf, pamIn = memberOf }: { memberOf: string[]; pamIn?: string[] }) => {
  const { service, deps } = build();
  const names: Record<string, string> = { [ORG_ID]: "Acme", [OTHER_ORG_ID]: "Globex" };
  deps.chatDeliveryService.openSlackModal.mockResolvedValue({
    integrationMissing: false,
    refusal: null,
    viewId: "V1"
  });
  deps.chatDeliveryService.updateSlackModal.mockResolvedValue({ integrationMissing: false, refusal: null });
  deps.chatDeliveryService.findSlackUserEmail.mockResolvedValue({ status: "found", email: "Riley@example.com" });
  Object.assign(deps.orgDAL, {
    findById: vi.fn(async (id: string) => ({
      id,
      rootOrgId: null,
      name: names[id],
      slug: `${names[id].toLowerCase()}-x1`
    }))
  });
  Object.assign(deps.membershipService, {
    findEffectiveOrgMembership: vi.fn(async ({ orgId }: { orgId: string }) =>
      memberOf.includes(orgId) ? { status: "accepted", isActive: true } : null
    )
  });
  Object.assign(deps.pamProjectResolver, { resolve: vi.fn(async (orgId: string) => orgId) });
  Object.assign(deps.pamAccountService, {
    listAccessible: vi.fn(async ({ projectId }: { projectId: string }) => {
      if (!pamIn.includes(projectId)) throw new ForbiddenRequestError({ message: "no" });
      return { accounts: [], totalCount: 0 };
    })
  });
  const run = () =>
    service.commandHandler.handle({ integrations: [FIRST, SECOND], slackUserId: SLACK_USER, triggerId: "trigger" });
  const lastUpdate = () => {
    const [input] = deps.chatDeliveryService.updateSlackModal.mock.lastCall as unknown as [
      { orgId: string; integrationId: string; view: { private_metadata: string; blocks: unknown[] } }
    ];
    const savedState = JSON.parse(input.view.private_metadata) as { orgId: string; userId?: string };
    return { ...input, text: JSON.stringify(input.view.blocks), state: savedState };
  };
  return { service, deps, run, lastUpdate };
};

const pickOrganization = (value: string, slackUserId = SLACK_USER) =>
  form({
    type: "block_actions",
    user: { id: slackUserId },
    team: { id: TEAM_ID },
    trigger_id: "trigger",
    view: {
      id: "V1",
      callback_id: PAM_SLACK_REQUEST_CALLBACK_ID,
      private_metadata: JSON.stringify({ ...FIRST, slackUserId: SLACK_USER })
    },
    actions: [{ action_id: PamSlackAction.Organization, selected_option: { value } }]
  });

describe("pamSlackRequestService organization routing", () => {
  test("goes straight to the accounts of the only organization the user belongs to", async () => {
    const { run, lastUpdate } = buildCommand({ memberOf: [OTHER_ORG_ID] });
    await run();
    expect(lastUpdate().text).toContain("Pick the account you need");
    expect(lastUpdate().text).not.toContain("Organization");
    expect(lastUpdate().state).toEqual({ ...SECOND, slackUserId: SLACK_USER, userId: USER_ID });
    expect(lastUpdate().integrationId).toBe(OTHER_INTEGRATION_ID);
  });

  test("asks which organization when the user is in PAM in several", async () => {
    const { run, lastUpdate } = buildCommand({ memberOf: [ORG_ID, OTHER_ORG_ID] });
    await run();
    expect(lastUpdate().text).toContain("Acme");
    expect(lastUpdate().text).toContain("Globex");
    expect(lastUpdate().text).toContain("globex-x1");
    expect(lastUpdate().state.userId).toBeUndefined();
  });

  test("skips an organization where the user isn't in PAM", async () => {
    const { run, lastUpdate } = buildCommand({ memberOf: [ORG_ID, OTHER_ORG_ID], pamIn: [OTHER_ORG_ID] });
    await run();
    expect(lastUpdate().state.orgId).toBe(OTHER_ORG_ID);
    expect(lastUpdate().text).toContain("Pick the account you need");
  });

  test.each([
    ["no organization", { memberOf: [] }, "couldn't match your Slack account"],
    ["organizations without PAM", { memberOf: [ORG_ID, OTHER_ORG_ID], pamIn: [] }, "in any of your organizations"],
    ["one organization without PAM", { memberOf: [ORG_ID], pamIn: [] }, "in this organization"]
  ])("explains why a member of %s can't request", async (_name, options, expected) => {
    const { run, lastUpdate } = buildCommand(options);
    await run();
    expect(lastUpdate().text).toContain(expected);
    expect(lastUpdate().text).not.toContain("Globex");
  });

  test("opens the modal through another organization when the first one's token was revoked", async () => {
    const { deps, run, lastUpdate } = buildCommand({ memberOf: [OTHER_ORG_ID] });
    deps.chatDeliveryService.openSlackModal.mockResolvedValueOnce({
      integrationMissing: false,
      refusal: { failure: "auth-rejected" },
      viewId: null
    });
    await run();
    expect(deps.chatDeliveryService.openSlackModal).toHaveBeenCalledTimes(2);
    expect(lastUpdate().text).toContain("Pick the account you need");
  });

  test("asks for a reconnect when the user's own organization can't update the modal", async () => {
    const { deps, run, lastUpdate } = buildCommand({ memberOf: [OTHER_ORG_ID] });
    deps.chatDeliveryService.updateSlackModal.mockResolvedValueOnce({
      integrationMissing: false,
      refusal: { failure: "auth-rejected" }
    } as never);
    await run();
    expect(lastUpdate().text).toContain("needs to be reconnected");
    expect(lastUpdate().integrationId).toBe(INTEGRATION_ID);
  });

  test("shows the accounts of the picked organization under its name", async () => {
    const { service, lastUpdate } = buildCommand({ memberOf: [ORG_ID, OTHER_ORG_ID] });
    await service.interactionHandler.handle(pickOrganization(`${OTHER_ORG_ID}:${OTHER_INTEGRATION_ID}`));
    expect(lastUpdate().text).toContain("Organization: Globex (globex-x1)");
    expect(lastUpdate().text).toContain("Pick the account you need");
    expect(lastUpdate().state).toMatchObject({ ...SECOND, userId: USER_ID });
  });

  test("uses only the picked organization's integration once it is chosen", async () => {
    const { service, deps } = buildCommand({ memberOf: [ORG_ID, OTHER_ORG_ID] });
    await service.interactionHandler.handle(pickOrganization(`${OTHER_ORG_ID}:${OTHER_INTEGRATION_ID}`));
    const updates = deps.chatDeliveryService.updateSlackModal.mock.calls as unknown as [{ integrationId: string }][];
    expect(updates.map(([input]) => input.integrationId)).toEqual([OTHER_INTEGRATION_ID, OTHER_INTEGRATION_ID]);
    expect(deps.chatDeliveryService.findSlackUserEmail).toHaveBeenCalledWith(expect.objectContaining(SECOND));
  });

  test("asks for a reconnect when the picked organization can't update the modal", async () => {
    const { service, deps, lastUpdate } = buildCommand({ memberOf: [ORG_ID, OTHER_ORG_ID] });
    deps.chatDeliveryService.updateSlackModal.mockResolvedValueOnce({
      integrationMissing: false,
      refusal: { failure: "auth-rejected" }
    } as never);
    await service.interactionHandler.handle(pickOrganization(`${OTHER_ORG_ID}:${OTHER_INTEGRATION_ID}`));
    expect(lastUpdate().text).toContain("needs to be reconnected");
    expect(lastUpdate().integrationId).toBe(INTEGRATION_ID);
  });

  test("refuses a picked organization the user has since left", async () => {
    const { service, lastUpdate } = buildCommand({ memberOf: [ORG_ID] });
    await service.interactionHandler.handle(pickOrganization(`${OTHER_ORG_ID}:${OTHER_INTEGRATION_ID}`));
    expect(lastUpdate().text).toContain("couldn't match your Slack account");
  });

  test.each([
    ["another Slack user", `${OTHER_ORG_ID}:${OTHER_INTEGRATION_ID}`, "U2"],
    ["a malformed value", "nope", SLACK_USER]
  ])("ignores an organization pick from %s", async (_name, value, slackUserId) => {
    const { service, deps } = buildCommand({ memberOf: [ORG_ID, OTHER_ORG_ID] });
    await service.interactionHandler.handle(pickOrganization(value, slackUserId));
    expect(deps.chatDeliveryService.updateSlackModal).not.toHaveBeenCalled();
  });
});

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
    deps.pamAccountService.listAccessible.mockRejectedValueOnce(new ForbiddenRequestError({ message: "no" }));
    expect(await service.interactionHandler.immediateResponse?.(suggestion())).toEqual({ options: [] });
  });

  test("another Slack user can't cancel the card", async () => {
    const { service, deps } = build();
    await service.interactionHandler.handle(cardClick(PamSlackAction.Cancel, "U2"));
    expect(deps.approvalRequestService.cancelRequest).not.toHaveBeenCalled();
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
    deps.approvalReads.listGrantsByRequestIds.mockResolvedValue([{ status: "active", expiresAt }] as never);
    await service.syncCards(ORG_ID, [REQUEST_ID]);
    expect(JSON.stringify(deps.chatDeliveryService.update.mock.lastCall)).toContain(until);

    deps.approvalReads.listGrantsByRequestIds.mockResolvedValue([{ status: "revoked", expiresAt }] as never);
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
    deps.membershipService.findEffectiveOrgMembership.mockResolvedValue({ status: "accepted", isActive: false });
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
    const pending = await deps.approvalReads.findRequest();
    deps.approvalReads.findRequest
      .mockResolvedValueOnce(pending)
      .mockResolvedValue({ ...pending, status: ApprovalRequestStatus.Approved });
    await service.syncCards(ORG_ID, [REQUEST_ID]);
    expect(deps.chatDeliveryService.update).toHaveBeenCalledTimes(2);
  });

  test("a card's Cancel does nothing once slash commands are turned off", async () => {
    const { service, deps } = build({ integrationEnabled: false });
    await service.interactionHandler.handle(cardClick(PamSlackAction.Cancel));
    expect(deps.approvalRequestService.cancelRequest).not.toHaveBeenCalled();
  });

  test("a card's Cancel works from the connected workspace", async () => {
    const { service, deps } = build();
    await service.interactionHandler.handle(cardClick(PamSlackAction.Cancel));
    expect(deps.approvalRequestService.cancelRequest).toHaveBeenCalledTimes(1);
  });

  test("a card from a replaced workspace can't cancel or request again", async () => {
    const { service, deps } = build();
    await service.interactionHandler.handle(cardClick(PamSlackAction.Cancel, SLACK_USER, "T-old"));
    await service.interactionHandler.handle(cardClick(PamSlackAction.RequestAgain, SLACK_USER, "T-old"));
    expect(deps.approvalRequestService.cancelRequest).not.toHaveBeenCalled();
    expect(deps.chatDeliveryService.openSlackModal).not.toHaveBeenCalled();
  });

  test("the card's CLI command targets the request's organization", async () => {
    const { service, deps } = build();
    await service.syncCards(ORG_ID, [REQUEST_ID]);
    expect(JSON.stringify(deps.chatDeliveryService.update.mock.lastCall)).toContain(`--org ${ORG_ID}`);
  });

  test("sends no thread reply once the status was already claimed", async () => {
    const { service, deps } = build();
    deps.pamAccessRequestSlackMessageDAL.claimNotifiedStatus.mockResolvedValueOnce(false);
    await service.syncCards(ORG_ID, [REQUEST_ID]);
    expect(deps.chatDeliveryService.sendSlackDirectMessageToUser).not.toHaveBeenCalled();
  });
});
