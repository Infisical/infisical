import { TApprovalRequests } from "@app/db/schemas";
import { TInAppNotificationService } from "@app/domains/platform/in-app-notifications/ce/module";
import { TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import { TUserGroupMembershipDALFactory } from "@app/ee/services/group/user-group-membership-dal";
import { getConfig } from "@app/lib/config/env";
import { TEventEmitter } from "@app/lib/knex/event-emitter";
import { logger } from "@app/lib/logger";
import { TOrgDALFactory } from "@app/services/org/org-dal";
import { sendSlackNotification } from "@app/services/slack/slack-fns";
import { TSlackIntegrationDALFactory } from "@app/services/slack/slack-integration-dal";
import { TSmtpService } from "@app/services/smtp/smtp-service";
import { TUserDALFactory } from "@app/services/user/user-dal";

import {
  ApprovalNotificationEvent,
  ApprovalPolicyType,
  ApprovalRequestClosure,
  ApproverType
} from "./approval-policy-enums";
import { TApprovalNotification, TApprovalResource } from "./approval-policy-types";
import { isActiveOrgMember } from "./approval-request-fns";
import { sendApprovalSlackDirectMessages, TApprovalSlackDmStores } from "./slack-direct-message/approval-slack-dm-fns";

const SELF_APPROVAL_BLOCKED_TYPES = new Set([ApprovalPolicyType.PamAccess, ApprovalPolicyType.CertCodeSigning]);

export type TApprovalNotificationDeps = {
  userGroupMembershipDAL: Pick<TUserGroupMembershipDALFactory, "find">;
  userDAL: Pick<TUserDALFactory, "find">;
  orgDAL: Pick<TOrgDALFactory, "findEffectiveOrgMembership" | "findById">;
  inAppNotificationService: Pick<TInAppNotificationService, "createUserNotifications">;
  smtpService: Pick<TSmtpService, "sendMail">;
  slackIntegrationDAL: Pick<TSlackIntegrationDALFactory, "findByIdWithWorkflowIntegrationDetails">;
  kmsDataKeyService: TKmsDataKeyService;
  slackDirectMessageStores?: TApprovalSlackDmStores;
  eventEmitter?: Pick<TEventEmitter, "emit">;
};

export const expandApproversToUserIds = async (
  approvers: { type: ApproverType; id: string }[],
  userGroupMembershipDAL: Pick<TUserGroupMembershipDALFactory, "find">
) => {
  const userIds = new Set(approvers.filter((a) => a.type === ApproverType.User).map((a) => a.id));

  const groupMembers = await Promise.all(
    approvers.filter((a) => a.type === ApproverType.Group).map((a) => userGroupMembershipDAL.find({ groupId: a.id }))
  );
  groupMembers.forEach((members) => members.forEach((m) => userIds.add(m.userId)));

  return userIds;
};

export const isDecision = (
  event: ApprovalNotificationEvent
): event is ApprovalNotificationEvent.Approved | ApprovalNotificationEvent.Rejected =>
  event === ApprovalNotificationEvent.Approved || event === ApprovalNotificationEvent.Rejected;

// The requester's notifications go only to a requester who is still an active member of the request's organization.
// A failed lookup leaves only the requester out, so the approvers and chat channels still get their notices.
const findActiveRequester = async (
  request: TApprovalRequests,
  { orgDAL }: Pick<TApprovalNotificationDeps, "orgDAL">
) => {
  if (!request.requesterId) return null;
  try {
    return (await isActiveOrgMember(orgDAL, request.requesterId, request.organizationId)) ? request.requesterId : null;
  } catch (err) {
    logger.error(
      { err, requestId: request.id },
      `Failed to check the requester's membership [requestId=${request.id}]`
    );
    return null;
  }
};

// A requester who decided their own request already knows the outcome.
const findDecisionRecipient = async (
  request: TApprovalRequests,
  actorId: string | undefined,
  deps: Pick<TApprovalNotificationDeps, "orgDAL">
) => (request.requesterId && request.requesterId !== actorId ? findActiveRequester(request, deps) : null);

// Only the notice's wording needs the name, so a failed lookup sends the notice without it.
const findDeciderName = async (
  actorId: string,
  request: TApprovalRequests,
  { userDAL }: Pick<TApprovalNotificationDeps, "userDAL">
) => {
  try {
    const [user] = await userDAL.find({ id: actorId });
    if (!user) return undefined;
    return `${user.firstName ?? ""} ${user.lastName ?? ""}`.trim() || user.email || user.username;
  } catch (err) {
    logger.error(
      { err, actorId, requestId: request.id },
      `Failed to look up the approver's name [requestId=${request.id}] [actorId=${actorId}]`
    );
    return undefined;
  }
};

const resolveRecipients = async (
  event: ApprovalNotificationEvent,
  request: TApprovalRequests,
  approvers: { type: ApproverType; id: string }[],
  actorId: string | undefined,
  decisionRecipient: string | null,
  deps: Pick<TApprovalNotificationDeps, "userGroupMembershipDAL" | "orgDAL">
) => {
  const { userGroupMembershipDAL } = deps;
  if (isDecision(event)) {
    return decisionRecipient ? new Set([decisionRecipient]) : new Set<string>();
  }

  if (event === ApprovalNotificationEvent.ApprovedActionFailed) {
    const userIds = await expandApproversToUserIds(approvers, userGroupMembershipDAL);
    const requesterId = await findActiveRequester(request, deps);
    if (requesterId) userIds.add(requesterId);
    return userIds;
  }

  const userIds = await expandApproversToUserIds(approvers, userGroupMembershipDAL);
  if (actorId) userIds.delete(actorId);
  if (
    event === ApprovalNotificationEvent.Requested &&
    request.requesterId &&
    SELF_APPROVAL_BLOCKED_TYPES.has(request.type as ApprovalPolicyType)
  ) {
    userIds.delete(request.requesterId);
  }
  return userIds;
};

const deliverToUsers = async (
  content: TApprovalNotification,
  recipientIds: Set<string>,
  request: TApprovalRequests,
  { userDAL, inAppNotificationService, smtpService }: TApprovalNotificationDeps,
  emailInBackground: boolean
) => {
  if (recipientIds.size === 0) return;

  if (content.inApp) {
    await inAppNotificationService.createUserNotifications(
      [...recipientIds].map((userId) => ({ userId, orgId: request.organizationId, ...content.inApp! }))
    );
  }

  // Without SMTP the mailer writes the whole email to the log, comments and justifications included.
  if (content.email && getConfig().isSmtpConfigured) {
    const { email } = content;
    const sendEmail = async () => {
      const users = await userDAL.find({ $in: { id: [...recipientIds] } });
      const recipients = users.map((user) => user.email).filter((address): address is string => Boolean(address));
      if (recipients.length > 0) {
        await smtpService.sendMail({ recipients, ...email });
      }
    };
    if (emailInBackground) {
      void sendEmail().catch((err: unknown) =>
        logger.error({ err, requestId: request.id }, `Failed to send approval email [requestId=${request.id}]`)
      );
    } else {
      await sendEmail();
    }
  }
};

const deliverToChat = async (
  content: TApprovalNotification,
  request: TApprovalRequests,
  { slackIntegrationDAL, kmsDataKeyService }: TApprovalNotificationDeps
) => {
  for (const delivery of content.chat ?? []) {
    // eslint-disable-next-line no-await-in-loop
    const slackIntegration = await slackIntegrationDAL.findByIdWithWorkflowIntegrationDetails(
      delivery.workflowIntegrationId
    );
    if (slackIntegration) {
      // eslint-disable-next-line no-await-in-loop
      await sendSlackNotification({
        orgId: request.organizationId,
        notification: delivery.notification,
        kmsDataKeyService,
        targetChannelIds: delivery.channelIds,
        slackIntegration
      });
    }
  }
};

export const dispatchApprovalNotification = async (
  {
    event,
    request,
    resource,
    approvers,
    actorId,
    comment,
    bypassReason,
    failureReason,
    emailInBackground = false
  }: {
    event: ApprovalNotificationEvent;
    request: TApprovalRequests;
    resource: TApprovalResource;
    approvers: { type: ApproverType; id: string }[];
    actorId?: string;
    comment?: string;
    bypassReason?: string;
    failureReason?: string;
    // Doesn't wait for the mail server, for a caller that has work to do once the in-app notice is queued.
    emailInBackground?: boolean;
  },
  deps: TApprovalNotificationDeps
) => {
  if (!resource.buildNotification) return;

  try {
    const eligibleApprovers = resource.filterActiveApprovers
      ? await resource.filterActiveApprovers(request, approvers)
      : approvers;

    const decisionRecipient = isDecision(event) ? await findDecisionRecipient(request, actorId, deps) : null;
    const decidedBy = decisionRecipient && actorId ? await findDeciderName(actorId, request, deps) : undefined;
    const content = await resource.buildNotification({
      event,
      request,
      decidedBy,
      comment,
      bypassReason,
      failureReason
    });
    if (!content) return;

    const recipientIds = await resolveRecipients(event, request, eligibleApprovers, actorId, decisionRecipient, deps);
    if (event === ApprovalNotificationEvent.Requested && content.slackDirectMessage) {
      // Not awaited: Slack calls run one approver at a time and must not hold up the request that triggered them.
      void sendApprovalSlackDirectMessages(
        {
          request,
          recipientUserIds: recipientIds,
          directMessage: content.slackDirectMessage,
          // The consumers re-read the request, so the closure named here does not decide the outcome shown.
          requestCloseRewrite: async () => {
            const closeEvent = resource.buildEvent?.({ event: ApprovalRequestClosure.Cancelled, request });
            if (closeEvent && deps.eventEmitter) await deps.eventEmitter.emit([closeEvent]);
          }
        },
        deps
      ).catch((err: unknown) =>
        logger.error({ err, requestId: request.id }, `Failed to send Slack approver DMs [requestId=${request.id}]`)
      );
    }
    await deliverToUsers(content, recipientIds, request, deps, emailInBackground);
    await deliverToChat(content, request, deps);
  } catch (err) {
    logger.error(
      { err, requestId: request.id, event },
      `Failed to deliver approval notifications [requestId=${request.id}] [event=${event}]`
    );
  }
};
