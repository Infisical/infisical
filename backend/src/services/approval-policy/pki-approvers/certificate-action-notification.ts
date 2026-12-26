import {
  ApprovalNotificationEvent,
  isApprovalDecisionEvent,
  TApprovalMessages
} from "@app/domains/platform/approvals/ce/module";
import { getCertificateDisplayName } from "@app/services/certificate/certificate-fns";

import { CERTIFICATE_ACTIONS, TCertificateActionPolicyType } from "./certificate-action-policy-fns";
import {
  buildPkiActionFailedNotification,
  buildPkiDecisionNotification,
  buildPkiReviewRequestedNotification
} from "./pki-decision-notification";

type TNamedCertificate = Parameters<typeof getCertificateDisplayName>[0];

export const buildCertificateActionNotification =
  (policyType: TCertificateActionPolicyType): NonNullable<TApprovalMessages["notification"]> =>
  async ({ event, request, decidedBy, comment, failureReason }) => {
    const { label, noun, verb } = CERTIFICATE_ACTIONS[policyType];
    const certificateName = getCertificateDisplayName(
      (request.requestData as { requestData: TNamedCertificate }).requestData
    );
    if (event === ApprovalNotificationEvent.ApprovedActionFailed) {
      return buildPkiActionFailedNotification({
        request,
        title: `Certificate ${label} Failed`,
        body: `The approved ${noun} of the certificate '${certificateName}' didn't complete. Reason: ${failureReason}`
      });
    }

    if (isApprovalDecisionEvent(event)) {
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

    return buildPkiReviewRequestedNotification({
      request,
      body: `${request.requesterName} asked to ${verb} the certificate '${certificateName}'.`,
      title: `Certificate ${label} Request`,
      requestType: `certificate ${noun} request`
    });
  };
