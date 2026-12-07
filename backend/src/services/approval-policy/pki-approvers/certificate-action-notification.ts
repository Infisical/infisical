import { NotificationType } from "@app/domains/platform/in-app-notifications/ce/module";
import { getConfig } from "@app/lib/config/env";
import { getCertificateDisplayName } from "@app/services/certificate/certificate-fns";
import { SmtpTemplates } from "@app/services/smtp/smtp-service";

import { ApprovalNotificationEvent } from "../approval-policy-enums";
import { TApprovalResource } from "../approval-policy-types";
import { CERTIFICATE_ACTIONS, TCertificateActionPolicyType } from "./certificate-action-policy-fns";
import { buildPkiDecisionNotification } from "./pki-decision-notification";

type TNamedCertificate = Parameters<typeof getCertificateDisplayName>[0];

export const buildCertificateActionNotification =
  (policyType: TCertificateActionPolicyType): NonNullable<TApprovalResource["buildNotification"]> =>
  async ({ event, request, decidedBy, comment, failureReason }) => {
    const { label, noun, verb } = CERTIFICATE_ACTIONS[policyType];
    const certificateName = getCertificateDisplayName(
      (request.requestData as { requestData: TNamedCertificate }).requestData
    );
    const cfg = getConfig();
    const approvalUrl = `${cfg.SITE_URL}/organizations/${request.organizationId}/cert-manager/approvals/${request.id}?policyType=${encodeURIComponent(request.type)}&from=root-requests`;

    if (event === ApprovalNotificationEvent.ApprovedActionFailed) {
      return {
        inApp: {
          type: NotificationType.APPROVED_ACTION_FAILED,
          title: `Certificate ${label} Failed`,
          body: `The approved ${noun} of the certificate '${certificateName}' didn't complete. Reason: ${failureReason}`,
          link: approvalUrl
        }
      };
    }

    if (event === ApprovalNotificationEvent.Approved || event === ApprovalNotificationEvent.Rejected) {
      return buildPkiDecisionNotification({
        event,
        request,
        decidedBy,
        comment,
        title: `Certificate ${label} Request`,
        requestType: `certificate ${noun} request`,
        describeRequest: (quote) => `request to ${verb} the certificate ${quote(certificateName)}`
      });
    }

    if (event !== ApprovalNotificationEvent.Requested) return null;

    return {
      inApp: {
        type: NotificationType.APPROVAL_REQUIRED,
        title: "Approval Required",
        body: `${request.requesterName} asked to ${verb} the certificate '${certificateName}'.`,
        link: approvalUrl
      },
      email: cfg.SITE_URL
        ? {
            subjectLine: `Certificate ${label} Request`,
            template: SmtpTemplates.PkiApprovalRequestNeedsReview,
            substitutions: {
              requesterName: request.requesterName,
              requesterEmail: request.requesterEmail || undefined,
              title: `Certificate ${label} Request`,
              requestType: `certificate ${noun} request`,
              justification: request.justification || undefined,
              approvalUrl
            }
          }
        : undefined
    };
  };
