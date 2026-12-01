import { z } from "zod";

import { CrlReason } from "@app/services/certificate/certificate-types";

import {
  BaseApprovalPolicySchema,
  BaseApprovalRequestGrantSchema,
  BaseApprovalRequestSchema,
  BaseCreateApprovalPolicySchema,
  BaseUpdateApprovalPolicySchema
} from "../approval-policy-schemas";

const ProfileSlugSchema = z.string().trim().min(1).max(255);

// Revocation is rare and destructive, so no actor skips its approval. A literal, unlike a refine, shows the only
// accepted value in the API docs.
const NoMachineIdentityBypassSchema = z.literal(false, {
  errorMap: () => ({ message: "Revocation approval policies can't be bypassed by machine identities" })
});

// Revocation has no auto-approval rules and no bypass, so a policy without a step would hold every request it
// matches with nobody able to approve it.
const CertRevocationPolicyStepsSchema = BaseCreateApprovalPolicySchema.shape.steps.min(
  1,
  "A revocation approval policy needs at least one approval step"
);

export const CertRevocationPolicyInputsSchema = z.object({
  profileName: ProfileSlugSchema,
  applicationId: z.string().uuid()
});

export const CertRevocationPolicyConditionsSchema = z
  .object({
    profileNames: ProfileSlugSchema.array().min(1).max(100)
  })
  .array()
  .min(1)
  .max(50);

export const CertRevocationPolicyConstraintsSchema = z.object({});

export const CertRevocationPolicyRequestDataSchema = z.object({
  certificateId: z.string().uuid(),
  serialNumber: z.string(),
  commonName: z.string(),
  profileId: z.string().uuid(),
  profileName: z.string(),
  applicationId: z.string().uuid(),
  revocationReason: z.nativeEnum(CrlReason)
});

export const CertRevocationPolicySchema = BaseApprovalPolicySchema.extend({
  conditions: z.object({
    version: z.literal(1),
    conditions: CertRevocationPolicyConditionsSchema
  }),
  constraints: z.object({
    version: z.literal(1),
    constraints: CertRevocationPolicyConstraintsSchema
  })
});

export const CreateCertRevocationPolicySchema = BaseCreateApprovalPolicySchema.extend({
  conditions: CertRevocationPolicyConditionsSchema,
  steps: CertRevocationPolicyStepsSchema,
  constraints: CertRevocationPolicyConstraintsSchema.optional().default({}),
  bypassForMachineIdentities: NoMachineIdentityBypassSchema.optional().default(false)
});

export const UpdateCertRevocationPolicySchema = BaseUpdateApprovalPolicySchema.extend({
  conditions: CertRevocationPolicyConditionsSchema.optional(),
  steps: CertRevocationPolicyStepsSchema.optional(),
  constraints: CertRevocationPolicyConstraintsSchema.optional(),
  bypassForMachineIdentities: NoMachineIdentityBypassSchema.optional()
});

export const CertRevocationRequestSchema = BaseApprovalRequestSchema.extend({
  requestData: z.object({
    version: z.literal(1),
    requestData: CertRevocationPolicyRequestDataSchema
  }),
  approversCanNoLongerApprove: z
    .boolean()
    .default(false)
    .describe(
      "Whether too few of the approvers this pending request was raised with can still approve it for it ever to pass. Set when requests are listed or one is fetched by ID. Once the policy has approvers who can approve, revoking the certificate again replaces such a request."
    )
});

export const CertRevocationRequestGrantSchema = BaseApprovalRequestGrantSchema.extend({
  attributes: CertRevocationPolicyRequestDataSchema
});
