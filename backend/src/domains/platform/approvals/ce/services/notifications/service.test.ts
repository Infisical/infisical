import { describe, expect, it, vi } from "vitest";

import { FakeMailer } from "@app/domains/lib/mail/testing/fake-mailer";
import { FakeEventEmitterService } from "@app/domains/platform/events/ce/testing/fake-event-emitter-service";
import { NotificationType } from "@app/domains/platform/in-app-notifications/ce/module";
import { FakeInAppNotificationService } from "@app/domains/platform/in-app-notifications/ce/testing/fake-in-app-notification-service";
import { FakeOrganizationsService } from "@app/domains/platform/organizations/ce/testing/fake-organizations-service";
import { FakeChatDeliveryService } from "@app/domains/platform/workflow-integrations/ce/testing/fake-chat-delivery-service";

import { ApprovalNotificationEvent, ApproverType } from "../../models/enums";
import { FakeApprovalType } from "../../testing/fake-approval-type";
import { FakeApproverDirectory } from "../../testing/fake-approver-directory";
import { TActiveApproversArgs, TApprovalNotification, TApprovalRequestView } from "../dependencies";
import { ApprovalNotificationService } from "./service";

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() } }));

const ORG_ID = "org-1";

const request = {
  id: "request-1",
  organizationId: ORG_ID,
  requesterId: "requester"
} as unknown as TApprovalRequestView;

const FAILED_ACTION: TApprovalNotification = {
  inApp: { type: NotificationType.APPROVED_ACTION_FAILED, title: "Revocation Failed", body: "failed" }
};

const DECISION_WITH_CHAT = {
  inApp: { type: NotificationType.ACCESS_APPROVAL_REQUEST_UPDATED, title: "Rejected", body: "rejected" },
  chat: [{ workflowIntegrationId: "slack-1", channelIds: ["C1"], message: {} }]
} as unknown as TApprovalNotification;

const setup = ({
  content = FAILED_ACTION,
  activeUserIds = ["requester"],
  isSmtpConfigured = true
}: { content?: TApprovalNotification; activeUserIds?: string[]; isSmtpConfigured?: boolean } = {}) => {
  const directory = new FakeApproverDirectory();
  directory.addUser("approver-1", "Alice", "Approver");
  directory.addUser("requester", "Rita", "Requester");
  activeUserIds.forEach((userId) => directory.addOrgMember(ORG_ID, userId));
  const groupId = directory.addGroup(ORG_ID, ["approver-1", "group-member"]);
  const organizations = new FakeOrganizationsService();
  const inApp = new FakeInAppNotificationService();
  const mailer = new FakeMailer();
  const chat = new FakeChatDeliveryService();
  const slackDirectMessages = { send: vi.fn().mockResolvedValue(undefined) };
  const service = new ApprovalNotificationService(
    directory.groupMemberService,
    directory.userService,
    { membershipService: directory.membershipService, organizationsService: organizations },
    inApp,
    mailer,
    chat,
    slackDirectMessages,
    new FakeEventEmitterService(),
    { isSmtpConfigured }
  );
  const buildNotification = vi.fn(async () => content);
  const type = new FakeApprovalType();
  type.messages = { notification: buildNotification };
  const approvers = [
    { type: ApproverType.User, id: "approver-1" },
    { type: ApproverType.Group, id: groupId }
  ];

  const notify = (
    event: ApprovalNotificationEvent,
    { decision = request, actorId }: { decision?: TApprovalRequestView; actorId?: string } = {}
  ) => service.notify({ type, event, request: decision, approvers, actorId });
  const recipients = () => inApp.sent.map((notification) => notification.userId).sort();

  return { type, directory, inApp, mailer, chat, slackDirectMessages, buildNotification, notify, recipients };
};

describe("ApprovalNotificationService recipients", () => {
  it("sends a failed approved action to the requester and every approver, once each", async () => {
    const { notify, recipients } = setup();

    await notify(ApprovalNotificationEvent.ApprovedActionFailed);

    expect(recipients()).toEqual(["approver-1", "group-member", "requester"]);
  });

  it("sends a decision to the requester only", async () => {
    const { notify, recipients } = setup();

    await notify(ApprovalNotificationEvent.Approved);

    expect(recipients()).toEqual(["requester"]);
  });

  it("names the user who decided, for the requester's notice", async () => {
    const { notify, buildNotification } = setup();

    await notify(ApprovalNotificationEvent.Rejected, { actorId: "approver-1" });

    expect(buildNotification).toHaveBeenCalledWith(expect.objectContaining({ decidedBy: "Alice Approver" }));
  });

  it.each([
    ["a requester who decided their own request", request, "requester"],
    ["a machine identity's request", { ...request, requesterId: null } as unknown as TApprovalRequestView, "approver-1"]
  ])("sends a decision on %s to nobody", async (_label, decision, actorId) => {
    const { notify, recipients } = setup();

    await notify(ApprovalNotificationEvent.Approved, { decision, actorId });

    expect(recipients()).toEqual([]);
  });

  it("leaves out the name of a decider who has none, rather than their email", async () => {
    const { notify, buildNotification, directory } = setup();
    directory.addUser("approver-1", "", "");

    await notify(ApprovalNotificationEvent.Rejected, { actorId: "approver-1" });

    expect(buildNotification).toHaveBeenCalledWith(expect.objectContaining({ decidedBy: undefined }));
  });

  it("doesn't look up the decider when nobody gets the notice", async () => {
    const { notify, buildNotification, directory } = setup();
    const findUser = vi.spyOn(directory.userService, "findUser");

    await notify(ApprovalNotificationEvent.Rejected, { actorId: "requester" });

    expect(findUser).not.toHaveBeenCalled();
    expect(buildNotification).toHaveBeenCalledWith(expect.objectContaining({ decidedBy: undefined }));
  });

  it("sends a PAM requester who rejected their own access request no denial notice", async () => {
    const { type, notify, recipients } = setup();
    type.approvers.selfApproval = { deny: "You cannot approve your own request" };

    await notify(ApprovalNotificationEvent.Rejected, {
      decision: { ...request, type: "pam-access" } as unknown as TApprovalRequestView,
      actorId: "requester"
    });

    expect(recipients()).toEqual([]);
  });

  it("sends a decision to nobody once the requester has left the organization or been deactivated", async () => {
    const { notify, recipients, buildNotification } = setup({ activeUserIds: [] });

    await notify(ApprovalNotificationEvent.Rejected, { actorId: "approver-1" });

    expect(recipients()).toEqual([]);
    expect(buildNotification).toHaveBeenCalledWith(expect.objectContaining({ decidedBy: undefined }));
  });

  it("still tells the approvers an approved action failed when the requester's membership can't be read", async () => {
    const { notify, recipients, directory } = setup();
    vi.spyOn(directory.membershipService, "findEffectiveOrgMembership").mockRejectedValue(new Error("db down"));

    await notify(ApprovalNotificationEvent.ApprovedActionFailed);

    expect(recipients()).toEqual(["approver-1", "group-member"]);
  });

  it("leaves a requester who is no longer an active member out of a failed approved action", async () => {
    const { notify, recipients } = setup({ activeUserIds: [] });

    await notify(ApprovalNotificationEvent.ApprovedActionFailed);

    expect(recipients()).toEqual(["approver-1", "group-member"]);
  });

  it("should leave out of a failed approved action the approvers the type's filterActiveApprovers drops", async () => {
    const { type, notify, recipients, inApp } = setup();
    const filterActiveApprovers = vi.fn(async ({ approvers }: TActiveApproversArgs) =>
      approvers.filter((approver) => approver.type === ApproverType.User)
    );

    type.approvers.filterActiveApprovers = filterActiveApprovers;
    await notify(ApprovalNotificationEvent.ApprovedActionFailed);

    expect(filterActiveApprovers).toHaveBeenCalledWith(
      expect.objectContaining({
        orgId: ORG_ID,
        approvers: [
          { type: ApproverType.User, id: "approver-1" },
          expect.objectContaining({ type: ApproverType.Group })
        ]
      })
    );
    expect(recipients()).toEqual(["approver-1", "requester"]);
    expect(inApp.sent).toHaveLength(2);
  });

  it("leaves the user who acted and, for a type that blocks self approval, the requester out of a new request", async () => {
    const { notify, recipients, directory } = setup();
    const groupId = directory.addGroup(ORG_ID, ["requester"]);

    await notify(ApprovalNotificationEvent.Requested, {
      decision: { ...request, type: "pam-access" } as unknown as TApprovalRequestView,
      actorId: "approver-1"
    });
    directory.removeFromGroup(groupId, "requester");

    expect(recipients()).toEqual(["group-member"]);
  });
});

describe("ApprovalNotificationService when the requester's membership can't be read", () => {
  it("still posts a decision to the request's chat channels", async () => {
    const { notify, inApp, chat, directory } = setup({ content: DECISION_WITH_CHAT });
    vi.spyOn(directory.membershipService, "findEffectiveOrgMembership").mockRejectedValue(new Error("db down"));

    await notify(ApprovalNotificationEvent.Rejected, { actorId: "approver-1" });

    expect(inApp.sent).toEqual([]);
    expect(chat.posts).toEqual([expect.objectContaining({ integrationId: "slack-1", channelIds: ["C1"] })]);
  });
});

describe("ApprovalNotificationService when the decider's name can't be read", () => {
  it("still sends the requester the decision without a name, and posts it to chat", async () => {
    const { notify, recipients, chat, directory, buildNotification } = setup({ content: DECISION_WITH_CHAT });
    vi.spyOn(directory.userService, "findUser").mockRejectedValue(new Error("db down"));

    await notify(ApprovalNotificationEvent.Rejected, { actorId: "approver-1" });

    expect(buildNotification).toHaveBeenCalledWith(expect.objectContaining({ decidedBy: undefined }));
    expect(recipients()).toEqual(["requester"]);
    expect(chat.posts).toEqual([expect.objectContaining({ integrationId: "slack-1", channelIds: ["C1"] })]);
  });
});

describe("ApprovalNotificationService email", () => {
  const DECISION_WITH_EMAIL = {
    inApp: { type: NotificationType.ACCESS_APPROVAL_REQUEST_UPDATED, title: "Rejected", body: "rejected" },
    email: { subjectLine: "Rejected", template: "pkiApprovalRequestDecided", substitutions: {} }
  } as unknown as TApprovalNotification;

  it("emails the recipients in one mail", async () => {
    const { notify, mailer } = setup({ content: DECISION_WITH_EMAIL });

    await notify(ApprovalNotificationEvent.Rejected, { actorId: "approver-1" });

    expect(mailer.sent).toEqual([
      expect.objectContaining({ recipients: ["rita@example.com"], subjectLine: "Rejected" })
    ]);
  });

  it("sends no email when SMTP isn't configured, so its contents aren't written to the log", async () => {
    const { notify, recipients, mailer } = setup({ content: DECISION_WITH_EMAIL, isSmtpConfigured: false });

    await notify(ApprovalNotificationEvent.Rejected, { actorId: "approver-1" });

    expect(recipients()).toEqual(["requester"]);
    expect(mailer.sent).toEqual([]);
  });
});

describe("ApprovalNotificationService Slack direct messages", () => {
  const WITH_DM = {
    ...FAILED_ACTION,
    slackDirectMessage: { workflowIntegrationId: "slack-1", allowDecisions: true, message: {} }
  } as unknown as TApprovalNotification;

  it("sends the approvers of a new request a DM", async () => {
    const { notify, slackDirectMessages } = setup({ content: WITH_DM });

    await notify(ApprovalNotificationEvent.Requested);

    expect(slackDirectMessages.send).toHaveBeenCalledWith(
      expect.objectContaining({ recipientUserIds: new Set(["approver-1", "group-member"]) })
    );
  });

  it("sends no DM for any other event", async () => {
    const { notify, slackDirectMessages } = setup({ content: WITH_DM });

    await notify(ApprovalNotificationEvent.Approved);

    expect(slackDirectMessages.send).not.toHaveBeenCalled();
  });
});
