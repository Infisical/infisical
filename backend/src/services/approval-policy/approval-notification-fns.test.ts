import { describe, expect, it, vi } from "vitest";

import { TApprovalRequests } from "@app/db/schemas";
import { NotificationType } from "@app/domains/platform/in-app-notifications/ce/module";

import { dispatchApprovalNotification, TApprovalNotificationDeps } from "./approval-notification-fns";
import { ApprovalNotificationEvent, ApproverType } from "./approval-policy-enums";
import { TApprovalResource } from "./approval-policy-types";

vi.mock("@app/lib/logger", () => ({ logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() } }));

const config = vi.hoisted(() => ({ isSmtpConfigured: true }));
vi.mock("@app/lib/config/env", () => ({ getConfig: () => config }));

const orgDALWith = (activeUserIds: string[]) => ({
  findEffectiveOrgMembership: vi.fn(async ({ actorId }: { actorId: string }) =>
    activeUserIds.includes(actorId) ? { isActive: true } : undefined
  ),
  findById: vi.fn().mockResolvedValue({ id: "org-1", rootOrgId: null })
});

const request = { id: "request-1", organizationId: "org-1", requesterId: "requester" } as TApprovalRequests;

const approvers = [
  { type: ApproverType.User, id: "approver-1" },
  { type: ApproverType.Group, id: "group-1" }
];

const deliver = async (
  event: ApprovalNotificationEvent,
  {
    decision = request,
    actorId,
    activeUserIds = ["requester"]
  }: { decision?: TApprovalRequests; actorId?: string; activeUserIds?: string[] } = {}
) => {
  const inAppNotificationService = { createUserNotifications: vi.fn().mockResolvedValue(undefined) };
  const deps = {
    userGroupMembershipDAL: {
      find: vi.fn().mockResolvedValue([{ userId: "approver-1" }, { userId: "group-member" }])
    },
    userDAL: {
      find: vi
        .fn()
        .mockResolvedValue([{ id: "approver-1", firstName: "Alice", lastName: "Approver", username: "alice" }])
    },
    inAppNotificationService,
    orgDAL: orgDALWith(activeUserIds)
  } as unknown as TApprovalNotificationDeps;
  const buildNotification = vi.fn(async () => ({
    inApp: { type: NotificationType.APPROVED_ACTION_FAILED, title: "Revocation Failed", body: "failed" }
  }));
  const resource = { buildNotification } as unknown as TApprovalResource;

  await dispatchApprovalNotification({ event, request: decision, resource, approvers, actorId }, deps);

  const recipients = inAppNotificationService.createUserNotifications.mock.calls.flatMap(([rows]) =>
    (rows as { userId: string }[]).map((row) => row.userId)
  );
  return { recipients, buildNotification };
};

describe("dispatchApprovalNotification recipients", () => {
  it("sends a failed approved action to the requester and every approver, once each", async () => {
    const { recipients } = await deliver(ApprovalNotificationEvent.ApprovedActionFailed);

    expect(recipients.sort()).toEqual(["approver-1", "group-member", "requester"]);
  });

  it("sends a decision to the requester only", async () => {
    const { recipients } = await deliver(ApprovalNotificationEvent.Approved);

    expect(recipients).toEqual(["requester"]);
  });

  it("names the user who decided, for the requester's notice", async () => {
    const { buildNotification } = await deliver(ApprovalNotificationEvent.Rejected, { actorId: "approver-1" });

    expect(buildNotification).toHaveBeenCalledWith(expect.objectContaining({ decidedBy: "Alice Approver" }));
  });

  it.each([
    ["a requester who decided their own request", request, "requester"],
    ["a machine identity's request", { ...request, requesterId: null } as TApprovalRequests, "approver-1"]
  ])("sends a decision on %s to nobody", async (_label, decision, actorId) => {
    const { recipients } = await deliver(ApprovalNotificationEvent.Approved, { decision, actorId });

    expect(recipients).toEqual([]);
  });

  it("doesn't look up the decider when nobody gets the notice", async () => {
    const { buildNotification } = await deliver(ApprovalNotificationEvent.Rejected, { actorId: "requester" });

    expect(buildNotification).toHaveBeenCalledWith(expect.objectContaining({ decidedBy: undefined }));
  });

  it("sends a PAM requester who rejected their own access request no denial notice", async () => {
    const { recipients } = await deliver(ApprovalNotificationEvent.Rejected, {
      decision: { ...request, type: "pam-access" } as TApprovalRequests,
      actorId: "requester"
    });

    expect(recipients).toEqual([]);
  });

  it("sends a decision to nobody once the requester has left the organization or been deactivated", async () => {
    const { recipients, buildNotification } = await deliver(ApprovalNotificationEvent.Rejected, {
      actorId: "approver-1",
      activeUserIds: []
    });

    expect(recipients).toEqual([]);
    expect(buildNotification).toHaveBeenCalledWith(expect.objectContaining({ decidedBy: undefined }));
  });

  it("still tells the approvers an approved action failed when the requester's membership can't be read", async () => {
    const inAppNotificationService = { createUserNotifications: vi.fn().mockResolvedValue(undefined) };
    const deps = {
      userGroupMembershipDAL: { find: vi.fn().mockResolvedValue([{ userId: "group-member" }]) },
      userDAL: { find: vi.fn().mockResolvedValue([]) },
      inAppNotificationService,
      orgDAL: { findEffectiveOrgMembership: vi.fn().mockRejectedValue(new Error("db down")), findById: vi.fn() }
    } as unknown as TApprovalNotificationDeps;
    const resource = {
      buildNotification: async () => ({
        inApp: { type: NotificationType.APPROVED_ACTION_FAILED, title: "Revocation Failed", body: "failed" }
      })
    } as unknown as TApprovalResource;

    await dispatchApprovalNotification(
      { event: ApprovalNotificationEvent.ApprovedActionFailed, request, resource, approvers },
      deps
    );

    const recipients = inAppNotificationService.createUserNotifications.mock.calls.flatMap(([rows]) =>
      (rows as { userId: string }[]).map((row) => row.userId)
    );
    expect(recipients.sort()).toEqual(["approver-1", "group-member"]);
  });

  it("leaves a requester who is no longer an active member out of a failed approved action", async () => {
    const { recipients } = await deliver(ApprovalNotificationEvent.ApprovedActionFailed, { activeUserIds: [] });

    expect(recipients.sort()).toEqual(["approver-1", "group-member"]);
  });
});

describe("dispatchApprovalNotification when the requester's membership can't be read", () => {
  it("still posts a decision to the request's chat channels", async () => {
    const findByIdWithWorkflowIntegrationDetails = vi.fn().mockResolvedValue(undefined);
    const createUserNotifications = vi.fn().mockResolvedValue(undefined);
    const deps = {
      userGroupMembershipDAL: { find: vi.fn().mockResolvedValue([]) },
      userDAL: { find: vi.fn().mockResolvedValue([]) },
      inAppNotificationService: { createUserNotifications },
      slackIntegrationDAL: { findByIdWithWorkflowIntegrationDetails },
      orgDAL: { findEffectiveOrgMembership: vi.fn().mockRejectedValue(new Error("db down")), findById: vi.fn() }
    } as unknown as TApprovalNotificationDeps;
    const resource = {
      buildNotification: async () => ({
        inApp: { type: NotificationType.ACCESS_APPROVAL_REQUEST_UPDATED, title: "Denied", body: "denied" },
        chat: [{ workflowIntegrationId: "slack-1", channelIds: ["C1"], notification: {} }]
      })
    } as unknown as TApprovalResource;

    await dispatchApprovalNotification(
      { event: ApprovalNotificationEvent.Rejected, request, resource, approvers, actorId: "approver-1" },
      deps
    );

    expect(createUserNotifications).not.toHaveBeenCalled();
    expect(findByIdWithWorkflowIntegrationDetails).toHaveBeenCalledWith("slack-1");
  });
});

describe("dispatchApprovalNotification when the decider's name can't be read", () => {
  it("still sends the requester the decision without a name, and posts it to chat", async () => {
    const findByIdWithWorkflowIntegrationDetails = vi.fn().mockResolvedValue(undefined);
    const createUserNotifications = vi.fn().mockResolvedValue(undefined);
    const deps = {
      userGroupMembershipDAL: { find: vi.fn().mockResolvedValue([]) },
      userDAL: { find: vi.fn().mockRejectedValue(new Error("db down")) },
      inAppNotificationService: { createUserNotifications },
      slackIntegrationDAL: { findByIdWithWorkflowIntegrationDetails },
      orgDAL: orgDALWith(["requester"])
    } as unknown as TApprovalNotificationDeps;
    const buildNotification = vi.fn(async () => ({
      inApp: { type: NotificationType.ACCESS_APPROVAL_REQUEST_UPDATED, title: "Rejected", body: "rejected" },
      chat: [{ workflowIntegrationId: "slack-1", channelIds: ["C1"], notification: {} }]
    }));
    const resource = { buildNotification } as unknown as TApprovalResource;

    await dispatchApprovalNotification(
      { event: ApprovalNotificationEvent.Rejected, request, resource, approvers, actorId: "approver-1" },
      deps
    );

    expect(buildNotification).toHaveBeenCalledWith(expect.objectContaining({ decidedBy: undefined }));
    expect(createUserNotifications).toHaveBeenCalledWith([expect.objectContaining({ userId: "requester" })]);
    expect(findByIdWithWorkflowIntegrationDetails).toHaveBeenCalledWith("slack-1");
  });
});

describe("dispatchApprovalNotification email", () => {
  it("returns once the in-app notice is queued when the email goes in the background", async () => {
    const createUserNotifications = vi.fn().mockResolvedValue(undefined);
    const deps = {
      userGroupMembershipDAL: { find: vi.fn().mockResolvedValue([]) },
      userDAL: { find: vi.fn().mockResolvedValue([{ id: "requester", email: "requester@example.com" }]) },
      inAppNotificationService: { createUserNotifications },
      smtpService: { sendMail: vi.fn(() => new Promise(() => {})) },
      orgDAL: orgDALWith(["requester"])
    } as unknown as TApprovalNotificationDeps;
    const resource = {
      buildNotification: async () => ({
        inApp: { type: NotificationType.ACCESS_APPROVAL_REQUEST_UPDATED, title: "Approved", body: "approved" },
        email: { subjectLine: "Approved", template: "pkiApprovalRequestDecided", substitutions: {} }
      })
    } as unknown as TApprovalResource;

    await dispatchApprovalNotification(
      {
        event: ApprovalNotificationEvent.Approved,
        request,
        resource,
        approvers,
        actorId: "approver-1",
        emailInBackground: true
      },
      deps
    );

    expect(createUserNotifications).toHaveBeenCalled();
  });

  it("sends no email when SMTP isn't configured, so its contents aren't written to the log", async () => {
    config.isSmtpConfigured = false;
    const createUserNotifications = vi.fn().mockResolvedValue(undefined);
    const sendMail = vi.fn().mockResolvedValue(undefined);
    const deps = {
      userGroupMembershipDAL: { find: vi.fn().mockResolvedValue([]) },
      userDAL: { find: vi.fn().mockResolvedValue([{ id: "requester", email: "requester@example.com" }]) },
      inAppNotificationService: { createUserNotifications },
      smtpService: { sendMail },
      orgDAL: orgDALWith(["requester"])
    } as unknown as TApprovalNotificationDeps;
    const resource = {
      buildNotification: async () => ({
        inApp: { type: NotificationType.ACCESS_APPROVAL_REQUEST_UPDATED, title: "Rejected", body: "rejected" },
        email: { subjectLine: "Rejected", template: "pkiApprovalRequestDecided", substitutions: {} }
      })
    } as unknown as TApprovalResource;

    try {
      await dispatchApprovalNotification(
        { event: ApprovalNotificationEvent.Rejected, request, resource, approvers, actorId: "approver-1" },
        deps
      );
    } finally {
      config.isSmtpConfigured = true;
    }

    expect(createUserNotifications).toHaveBeenCalled();
    expect(sendMail).not.toHaveBeenCalled();
  });
});
