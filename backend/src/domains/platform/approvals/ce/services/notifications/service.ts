import type { TDomainMailer } from "@app/domains/lib/mail";
import type { TGroupMemberService } from "@app/domains/platform/access-control/ce/module";
import type { TEventEmitterService } from "@app/domains/platform/events/ce/module";
import type { TInAppNotificationService } from "@app/domains/platform/in-app-notifications/ce/module";
import type { TUserService } from "@app/domains/platform/user-accounts/ce/module";
import type { TChatDeliveryService } from "@app/domains/platform/workflow-integrations/ce/module";
import { logger } from "@app/lib/logger";

import {
  ApprovalNotificationEvent,
  ApprovalPolicyType,
  ApprovalRequestClosure,
  ApproverType,
  isApprovalDecisionEvent
} from "../../models/enums";
import { TApprovalApprover, TApprovalNotification, TApprovalRequestView, TApprovalType } from "../dependencies";
import { isActiveOrgMember, TActiveOrgMemberDeps } from "../helpers/active-org-member";
import type { TApprovalSlackDirectMessageService } from "../slack-direct-messages/service";

const SELF_APPROVAL_BLOCKED_TYPES = new Set<string>([ApprovalPolicyType.PamAccess, ApprovalPolicyType.CertCodeSigning]);

export type TApprovalNotificationService = {
  // Delivers the type's notice about a request: in-app and by email to its recipients, to the chat channels the type
  // names, and as Slack DMs to the approvers of a new request. Never throws: a failed delivery is logged.
  notify(args: {
    type: TApprovalType;
    event: ApprovalNotificationEvent;
    request: TApprovalRequestView;
    approvers: TApprovalApprover[];
    actorId?: string;
    comment?: string;
    bypassReason?: string;
    failureReason?: string;
  }): Promise<void>;
};

export class ApprovalNotificationService implements TApprovalNotificationService {
  constructor(
    private readonly groupMemberService: Pick<TGroupMemberService, "listUserIdsByGroupIds">,
    private readonly userService: Pick<TUserService, "findUser" | "listUsersByIds">,
    private readonly memberDeps: TActiveOrgMemberDeps,
    private readonly inAppNotificationService: Pick<TInAppNotificationService, "createUserNotifications">,
    private readonly mailer: Pick<TDomainMailer, "sendMail">,
    private readonly chatDeliveryService: Pick<TChatDeliveryService, "post">,
    private readonly approvalSlackDirectMessageService: Pick<TApprovalSlackDirectMessageService, "send">,
    private readonly eventEmitterService: Pick<TEventEmitterService, "emit">,
    private readonly config: { isSmtpConfigured: boolean }
  ) {}

  async notify({
    type,
    event,
    request,
    approvers,
    actorId,
    comment,
    bypassReason,
    failureReason
  }: Parameters<TApprovalNotificationService["notify"]>[0]): Promise<void> {
    if (!type.buildNotification) return;

    try {
      const eligibleApprovers = type.filterActiveApprovers
        ? await type.filterActiveApprovers(request, approvers)
        : approvers;

      const decisionRecipient = isApprovalDecisionEvent(event)
        ? await this.findDecisionRecipient(request, actorId)
        : null;
      const decidedBy = decisionRecipient && actorId ? await this.findDeciderName(actorId, request) : undefined;
      const content = await type.buildNotification({
        event,
        request,
        decidedBy,
        comment,
        bypassReason,
        failureReason
      });
      if (!content) return;

      const recipientIds = await this.resolveRecipients(event, request, eligibleApprovers, actorId, decisionRecipient);
      if (event === ApprovalNotificationEvent.Requested && content.slackDirectMessage) {
        // Not awaited: Slack calls run one approver at a time and must not hold up the request that triggered them.
        void this.approvalSlackDirectMessageService
          .send({
            request,
            recipientUserIds: recipientIds,
            directMessage: content.slackDirectMessage,
            // The consumers re-read the request, so the closure named here does not decide the outcome shown.
            requestCloseRewrite: async () => {
              const closeEvent = type.buildEvent?.({ event: ApprovalRequestClosure.Cancelled, request });
              if (closeEvent) await this.eventEmitterService.emit([closeEvent]);
            }
          })
          .catch((err: unknown) =>
            logger.error({ err, requestId: request.id }, `Failed to send Slack approver DMs [requestId=${request.id}]`)
          );
      }
      await this.deliverToUsers(content, recipientIds, request);
      await this.deliverToChat(content, request);
    } catch (err) {
      logger.error(
        { err, requestId: request.id, event },
        `Failed to deliver approval notifications [requestId=${request.id}] [event=${event}]`
      );
    }
  }

  private async expandApproversToUserIds(approvers: TApprovalApprover[]): Promise<Set<string>> {
    const userIds = new Set(approvers.filter(({ type }) => type === ApproverType.User).map(({ id }) => id));
    const groupIds = approvers.filter(({ type }) => type === ApproverType.Group).map(({ id }) => id);
    if (groupIds.length) {
      const membersByGroupId = await this.groupMemberService.listUserIdsByGroupIds(groupIds);
      membersByGroupId.forEach((members) => members.forEach((userId) => userIds.add(userId)));
    }
    return userIds;
  }

  // The requester's notifications go only to a requester who is still an active member of the request's organization.
  // A failed lookup leaves only the requester out, so the approvers and chat channels still get their notices.
  private async findActiveRequester(request: TApprovalRequestView): Promise<string | null> {
    if (!request.requesterId) return null;
    try {
      return (await isActiveOrgMember(this.memberDeps, request.requesterId, request.organizationId))
        ? request.requesterId
        : null;
    } catch (err) {
      logger.error(
        { err, requestId: request.id },
        `Failed to check the requester's membership [requestId=${request.id}]`
      );
      return null;
    }
  }

  // A requester who decided their own request already knows the outcome.
  private async findDecisionRecipient(request: TApprovalRequestView, actorId?: string): Promise<string | null> {
    return request.requesterId && request.requesterId !== actorId ? this.findActiveRequester(request) : null;
  }

  // Only the notice's wording needs the name, so a failed lookup sends the notice without it.
  private async findDeciderName(actorId: string, request: TApprovalRequestView): Promise<string | undefined> {
    try {
      const user = await this.userService.findUser(actorId);
      if (!user) return undefined;
      return `${user.firstName ?? ""} ${user.lastName ?? ""}`.trim() || undefined;
    } catch (err) {
      logger.error(
        { err, actorId, requestId: request.id },
        `Failed to look up the approver's name [requestId=${request.id}] [actorId=${actorId}]`
      );
      return undefined;
    }
  }

  private async resolveRecipients(
    event: ApprovalNotificationEvent,
    request: TApprovalRequestView,
    approvers: TApprovalApprover[],
    actorId: string | undefined,
    decisionRecipient: string | null
  ): Promise<Set<string>> {
    if (isApprovalDecisionEvent(event)) {
      return decisionRecipient ? new Set([decisionRecipient]) : new Set<string>();
    }

    if (event === ApprovalNotificationEvent.ApprovedActionFailed) {
      const userIds = await this.expandApproversToUserIds(approvers);
      const requesterId = await this.findActiveRequester(request);
      if (requesterId) userIds.add(requesterId);
      return userIds;
    }

    const userIds = await this.expandApproversToUserIds(approvers);
    if (actorId) userIds.delete(actorId);
    if (
      event === ApprovalNotificationEvent.Requested &&
      request.requesterId &&
      SELF_APPROVAL_BLOCKED_TYPES.has(request.type)
    ) {
      userIds.delete(request.requesterId);
    }
    return userIds;
  }

  private async deliverToUsers(
    content: TApprovalNotification,
    recipientIds: Set<string>,
    request: TApprovalRequestView
  ): Promise<void> {
    if (recipientIds.size === 0) return;

    const { inApp, email } = content;
    if (inApp) {
      await this.inAppNotificationService.createUserNotifications(
        [...recipientIds].map((userId) => ({ userId, orgId: request.organizationId, ...inApp }))
      );
    }

    // Without SMTP the mailer writes the whole email to the log, comments and justifications included.
    if (email && this.config.isSmtpConfigured) {
      const users = await this.userService.listUsersByIds([...recipientIds]);
      const recipients = users.map((user) => user.email).filter((address): address is string => Boolean(address));
      if (recipients.length > 0) {
        await this.mailer.sendMail({ recipients, ...email });
      }
    }
  }

  private async deliverToChat(content: TApprovalNotification, request: TApprovalRequestView): Promise<void> {
    for (const delivery of content.chat ?? []) {
      // eslint-disable-next-line no-await-in-loop
      const result = await this.chatDeliveryService.post({
        orgId: request.organizationId,
        integrationId: delivery.workflowIntegrationId,
        channelIds: delivery.channelIds,
        message: delivery.message
      });
      if (!result.integrationMissing) {
        result.channels
          .filter((channel) => !channel.delivered)
          .forEach((channel) =>
            logger.error(
              { requestId: request.id, channelId: channel.channelId, failure: channel.failure },
              `Failed to post approval notification to chat channel [requestId=${request.id}] [channelId=${channel.channelId}]`
            )
          );
      }
    }
  }
}
