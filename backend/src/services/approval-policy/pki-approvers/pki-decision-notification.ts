import { TApprovalRequests } from "@app/db/schemas";
import { NotificationType } from "@app/domains/platform/in-app-notifications/ce/module";
import { escapeMarkdown } from "@app/ee/services/pam-access-request/pam-access-request-fns";
import { getConfig } from "@app/lib/config/env";
import { SmtpTemplates } from "@app/services/smtp/smtp-service";

import { ApprovalNotificationEvent } from "../approval-policy-enums";
import { TApprovalNotification } from "../approval-policy-types";

// What the requester reads when a Certificate Manager request is approved or rejected. Says "approved" and never
// "issued": an external CA issues after the approval, and the action can still fail, which sends its own notice.
export const buildPkiDecisionNotification = ({
  event,
  request,
  decidedBy,
  comment,
  title,
  requestType,
  describeRequest
}: {
  event: ApprovalNotificationEvent.Approved | ApprovalNotificationEvent.Rejected;
  request: TApprovalRequests;
  decidedBy?: string;
  comment?: string;
  // Title case, such as "Certificate Request"; the decision is appended.
  title: string;
  // Lower case, such as "certificate request".
  requestType: string;
  // Completes "approved your ...", such as "request for the certificate 'api.example.com'".
  describeRequest: (quote: (name: string) => string) => string;
}): TApprovalNotification => {
  const cfg = getConfig();
  const decision = event === ApprovalNotificationEvent.Approved ? "approved" : "rejected";
  const fullTitle = `${title} ${event === ApprovalNotificationEvent.Approved ? "Approved" : "Rejected"}`;
  const requestUrl = `${cfg.SITE_URL}/organizations/${request.organizationId}/cert-manager/approvals/${request.id}?policyType=${encodeURIComponent(request.type)}&from=root-requests`;

  const inAppRequest = describeRequest((name) => `'${escapeMarkdown(name)}'`);
  const inAppComment = comment ? ` Comment: "${escapeMarkdown(comment)}"` : "";

  return {
    inApp: {
      type: NotificationType.ACCESS_APPROVAL_REQUEST_UPDATED,
      title: fullTitle,
      body: decidedBy
        ? `**${escapeMarkdown(decidedBy)}** ${decision} your ${inAppRequest}.${inAppComment}`
        : `Your ${inAppRequest} was ${decision}.${inAppComment}`,
      link: requestUrl
    },
    email: cfg.SITE_URL
      ? {
          subjectLine: fullTitle,
          template: SmtpTemplates.PkiApprovalRequestDecided,
          substitutions: {
            title: fullTitle,
            decision,
            requestType,
            requestDescription: describeRequest((name) => `'${name}'`),
            decidedBy,
            comment: comment || undefined,
            requestUrl
          }
        }
      : undefined
  };
};
