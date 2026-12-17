import crypto from "node:crypto";

import { TEventInput } from "@app/domains/platform/events/ce/module";

export const SECRET_ACCESS_POLICY_RESOURCE_TYPE = "secret.access-policy";

export enum SecretAccessRequestEvent {
  Requested = "secret.access-policy.access-requested",
  Approved = "secret.access-policy.access-request-approved",
  Denied = "secret.access-policy.access-request-denied",
  Bypassed = "secret.access-policy.access-request-bypassed"
}

export const buildSecretAccessRequestEvent = (
  event: SecretAccessRequestEvent,
  request: { id: string; organizationId: string; projectId: string; policyId: string; currentStep: number }
): TEventInput => ({
  id: crypto.randomUUID(),
  type: event,
  data: {
    orgId: request.organizationId,
    projectId: request.projectId,
    resourceType: SECRET_ACCESS_POLICY_RESOURCE_TYPE,
    resourceId: request.policyId,
    targetIds: [request.id],
    stepNumber: request.currentStep
  }
});
