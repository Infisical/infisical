import crypto from "node:crypto";

import { TEventInput } from "@app/domains/platform/events/ce/module";

export const SECRET_CHANGE_POLICY_RESOURCE_TYPE = "secret.change-policy";

export enum SecretChangeRequestEvent {
  Requested = "secret.change-policy.change-requested",
  Approved = "secret.change-policy.change-request-approved",
  Rejected = "secret.change-policy.change-request-rejected",
  Bypassed = "secret.change-policy.change-request-bypassed"
}

export const buildSecretChangeRequestEvent = (
  event: SecretChangeRequestEvent,
  request: { id: string; organizationId: string; projectId: string; policyId: string; currentStep: number }
): TEventInput => ({
  id: crypto.randomUUID(),
  type: event,
  data: {
    orgId: request.organizationId,
    projectId: request.projectId,
    resourceType: SECRET_CHANGE_POLICY_RESOURCE_TYPE,
    resourceId: request.policyId,
    targetIds: [request.id],
    stepNumber: request.currentStep
  }
});
