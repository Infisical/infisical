import { z } from "zod";

import { BaseApprovalPolicySchema, BaseCreateApprovalPolicySchema } from "../approval-policy-schemas";
import { CERTIFICATE_ACTIONS, TCertificateActionPolicyType } from "./certificate-action-policy-fns";

const ProfileSlugSchema = z.string().trim().min(1).max(255);

const PkiApprovalPolicyStepSchema = BaseCreateApprovalPolicySchema.shape.steps.element.extend({
  approvers: BaseCreateApprovalPolicySchema.shape.steps.element.shape.approvers.max(100)
});

export const PkiApprovalPolicyStepsSchema = PkiApprovalPolicyStepSchema.array().max(10);

// Certificate actions are rare and destructive, so no actor skips their approval. A literal, unlike a refine, shows the
// only accepted value in the API docs.
export const buildNoMachineIdentityBypassSchema = (policyType: TCertificateActionPolicyType) =>
  z.literal(false, {
    errorMap: () => ({
      message: `${CERTIFICATE_ACTIONS[policyType].label} approval policies can't be bypassed by machine identities`
    })
  });

// These policies have no auto-approval rules and no bypass, so a policy without a step would hold every request it
// matches with nobody able to approve it.
export const buildCertificateActionStepsSchema = (policyType: TCertificateActionPolicyType) =>
  PkiApprovalPolicyStepsSchema.min(
    1,
    `A ${CERTIFICATE_ACTIONS[policyType].noun} approval policy needs at least one approval step`
  );

export const CertificateActionPolicyInputsSchema = z.object({
  profileName: ProfileSlugSchema,
  applicationId: z.string().uuid()
});

export const CertificateActionPolicyConditionsSchema = z
  .object({
    profileNames: ProfileSlugSchema.array().min(1).max(100)
  })
  .array()
  .min(1)
  .max(50);

export const CertificateActionPolicyConstraintsSchema = z.object({});

export const CertificateActionPolicySchema = BaseApprovalPolicySchema.extend({
  conditions: z.object({
    version: z.literal(1),
    // Not the create schema: a policy whose profiles were all deleted covers none, and still has to be readable.
    conditions: z.object({ profileNames: z.string().array() }).array()
  }),
  constraints: z.object({
    version: z.literal(1),
    constraints: CertificateActionPolicyConstraintsSchema
  })
});

export const CertificateActionRequestDataSchema = z.object({
  certificateId: z.string().uuid(),
  serialNumber: z.string(),
  commonName: z.string(),
  profileId: z.string().uuid(),
  profileName: z.string(),
  applicationId: z.string().uuid()
});

export const buildApproversCanNoLongerApproveSchema = (policyType: TCertificateActionPolicyType) =>
  z
    .boolean()
    .default(false)
    .describe(
      `Whether too few of the approvers this pending request was raised with can still approve it for it ever to pass. Checked only when requests are listed or one is fetched by ID, and only for a pending request that hasn't expired. Every other request, and every other response, returns false. Once every step of the policy has as many approvers who can approve as it requires, ${CERTIFICATE_ACTIONS[policyType].gerund} the certificate again replaces such a request.`
    );
