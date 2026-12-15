import crypto from "node:crypto";

import { z } from "zod";

import { EventDefinition, TEventInput } from "@app/domains/platform/events/ce/module";
import { ApprovalNotificationEvent, ApprovalRequestClosure } from "@app/services/approval-policy/approval-policy-enums";

export const PAM_FOLDER_RESOURCE_TYPE = "pam.folder";

export enum PamAccessRequestEvent {
  Requested = "pam.folder.access-requested",
  Approved = "pam.folder.access-request-approved",
  Denied = "pam.folder.access-request-denied",
  Bypassed = "pam.folder.access-request-bypassed"
}

const PamAccessRequestClosedEventDataSchema = z.object({
  orgId: z.string().uuid(),
  projectId: z.string(),
  resourceType: z.literal(PAM_FOLDER_RESOURCE_TYPE),
  resourceId: z.string(),
  targetIds: z.array(z.string()).min(1)
});

// Not alert events: they exist only to mark an earlier Slack request message as closed.
export const PamAccessRequestCancelledEventV1 = EventDefinition.define({
  domain: "pam",
  entity: "access-request",
  action: "cancelled",
  version: 1,
  data: PamAccessRequestClosedEventDataSchema
});

export const PamAccessRequestExpiredEventV1 = EventDefinition.define({
  domain: "pam",
  entity: "access-request",
  action: "expired",
  version: 1,
  data: PamAccessRequestClosedEventDataSchema
});

// A failed post-approval action has no PAM domain event; every other approval event must map to one.
const EVENT_BY_APPROVAL_EVENT: Record<
  Exclude<ApprovalNotificationEvent, ApprovalNotificationEvent.ApprovedActionFailed> | ApprovalRequestClosure,
  string
> = {
  [ApprovalRequestClosure.Cancelled]: PamAccessRequestCancelledEventV1.type,
  [ApprovalRequestClosure.Expired]: PamAccessRequestExpiredEventV1.type,
  [ApprovalNotificationEvent.Requested]: PamAccessRequestEvent.Requested,
  [ApprovalNotificationEvent.Approved]: PamAccessRequestEvent.Approved,
  [ApprovalNotificationEvent.Rejected]: PamAccessRequestEvent.Denied,
  [ApprovalNotificationEvent.Bypassed]: PamAccessRequestEvent.Bypassed,
  [ApprovalNotificationEvent.AutoApproved]: PamAccessRequestEvent.Approved
};

export const buildPamAccessRequestEvent = ({
  event,
  requestId,
  orgId,
  projectId,
  folderId
}: {
  event: ApprovalNotificationEvent | ApprovalRequestClosure;
  requestId: string;
  orgId: string;
  projectId: string;
  folderId: string;
}): TEventInput | null => {
  if (event === ApprovalNotificationEvent.ApprovedActionFailed) return null;
  const type = EVENT_BY_APPROVAL_EVENT[event];

  return {
    id: crypto.randomUUID(),
    type,
    data: {
      orgId,
      projectId,
      resourceType: PAM_FOLDER_RESOURCE_TYPE,
      resourceId: folderId,
      targetIds: [requestId]
    }
  };
};
