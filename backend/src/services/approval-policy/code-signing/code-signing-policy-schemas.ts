import RE2 from "re2";
import { z } from "zod";

import { ms } from "@app/lib/ms";
import { auditSafeText } from "@app/server/lib/schemas";

import {
  BaseApprovalPolicySchema,
  BaseApprovalRequestGrantSchema,
  BaseApprovalRequestSchema,
  BaseCreateApprovalPolicySchema,
  BaseCreateApprovalRequestSchema,
  BaseUpdateApprovalPolicySchema
} from "../approval-policy-schemas";
import { PkiApprovalPolicyStepsSchema } from "../pki-approvers/certificate-action-policy-schemas";
import { CodeSigningScopeField } from "./code-signing-policy-enums";

export const CodeSigningPolicyInputsSchema = z.object({
  signerId: z.string().uuid(),
  approvalPolicyId: z.string().uuid()
});

export const CodeSigningPolicyConditionsSchema = z.object({}).array();

export const SigningWindowDurationSchema = z.string().refine(
  (val) => {
    const duration = ms(val) / 1000;
    // 1 minute to 30 days
    return duration >= 60 && duration <= 2592000;
  },
  { message: "Window duration must be between 1 minute and 30 days" }
);

export const MAX_SIGNING_COMMAND_LENGTH = 32767;

const MAX_SIGNING_JUSTIFICATION_LENGTH = 2048;

const SHA256_HEX_RE = new RE2("^[a-fA-F0-9]{64}$");

const scopeText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .optional()
    .transform((value) => (value === "" ? undefined : value));

const scopeSha256 = (message: string) =>
  z
    .string()
    .trim()
    .max(64)
    .optional()
    .transform((value) => (value === "" ? undefined : value))
    .refine((value) => value === undefined || SHA256_HEX_RE.test(value), message);

export const CodeSigningScopeSchema = z.object({
  [CodeSigningScopeField.Command]: scopeText(MAX_SIGNING_COMMAND_LENGTH),
  [CodeSigningScopeField.SigningApplication]: scopeText(256),
  [CodeSigningScopeField.SigningApplicationHash]: scopeSha256(
    "Signing application checksum must be a 64-character SHA-256 hex string"
  ),
  [CodeSigningScopeField.Hostname]: scopeText(256),
  [CodeSigningScopeField.OsUsername]: scopeText(256),
  [CodeSigningScopeField.IpAddress]: z
    .string()
    .trim()
    .max(45)
    .optional()
    .transform((value) => (value === "" ? undefined : value))
    .refine((value) => value === undefined || z.string().ip().safeParse(value).success, "Must be a valid IP address"),
  [CodeSigningScopeField.DataHash]: scopeSha256("Data hash must be a 64-character SHA-256 hex string")
});

export const CodeSigningScopeInputSchema = CodeSigningScopeSchema.strict();

export const CodeSigningRequestScopeInputSchema = CodeSigningScopeSchema.extend({
  [CodeSigningScopeField.IpAddress]: CodeSigningScopeSchema.shape[CodeSigningScopeField.IpAddress].nullable()
}).strict();

export const CODE_SIGNING_SCOPE_API_DESCRIPTION =
  "Optional parameters to scope this approval to (command, signingApplication, signingApplicationHash, hostname, osUsername, ipAddress, dataHash). Every value declared here must match at signing time or the sign call is denied; parameters left out are not restricted. A command must match exactly, apart from whitespace, so a different order of options is a different command. ipAddress is compared against the address the sign call arrives from and dataHash against the digest of the submitted payload, so those two hold even if a caller reports something else. A machine identity that declares a scope without naming ipAddress has it filled in with the address the request arrives from; send null to leave signing unrestricted by address.";

export const CodeSigningPolicyConstraintsSchema = z
  .object({
    maxWindowDuration: SigningWindowDurationSchema.optional(),
    maxSignings: z.number().int().positive().optional()
  })
  .refine((data) => data.maxWindowDuration || data.maxSignings, {
    message: "At least one constraint (maxWindowDuration or maxSignings) is required"
  });

export const CodeSigningPolicyRequestDataSchema = z.object({
  signerId: z.string().uuid(),
  approvalPolicyId: z.string().uuid(),
  signerName: z.string(),
  justification: z.string().max(MAX_SIGNING_JUSTIFICATION_LENGTH).optional(),
  requestedWindowDuration: SigningWindowDurationSchema.optional(),
  requestedSignings: z.number().int().positive().optional(),
  scope: CodeSigningScopeSchema.optional()
});

// Signers created before the Approvals module stored their policy unversioned, as conditions {} and constraints {} or
// { constraints }, and nothing rewrites those rows, so the response reads that shape as version 1.
const withLegacyEnvelopeVersion = (key: "conditions" | "constraints") => (value: unknown) =>
  value && typeof value === "object" && !Array.isArray(value) && !("version" in value)
    ? { [key]: {}, ...value, version: 1 }
    : value;

// A signer's own policy is stored with conditions {} and may have no constraint set, so the response accepts both.
export const CodeSigningPolicySchema = BaseApprovalPolicySchema.extend({
  conditions: z.preprocess(
    withLegacyEnvelopeVersion("conditions"),
    z.object({
      version: z.literal(1),
      conditions: z.preprocess(
        (value: unknown) => (Array.isArray(value) ? (value as unknown[]) : []),
        CodeSigningPolicyConditionsSchema
      )
    })
  ),
  constraints: z.preprocess(
    withLegacyEnvelopeVersion("constraints"),
    z.object({
      version: z.literal(1),
      constraints: z.object({
        maxWindowDuration: z.string().nullish(),
        maxSignings: z.number().int().positive().nullish()
      })
    })
  )
});

export const CreateCodeSigningPolicySchema = BaseCreateApprovalPolicySchema.extend({
  conditions: CodeSigningPolicyConditionsSchema.default([]),
  steps: PkiApprovalPolicyStepsSchema,
  constraints: CodeSigningPolicyConstraintsSchema
});

export const UpdateCodeSigningPolicySchema = BaseUpdateApprovalPolicySchema.extend({
  conditions: CodeSigningPolicyConditionsSchema.optional(),
  steps: PkiApprovalPolicyStepsSchema.optional(),
  constraints: CodeSigningPolicyConstraintsSchema.optional()
});

export const CodeSigningRequestSchema = BaseApprovalRequestSchema.extend({
  requestData: z.object({
    version: z.literal(1),
    requestData: CodeSigningPolicyRequestDataSchema
  })
});

export const signingJustificationSchema = ({ required = false }: { required?: boolean } = {}) => {
  const text = z.string().trim().max(MAX_SIGNING_JUSTIFICATION_LENGTH);
  return auditSafeText(required ? text.min(1) : text, { allowMultiline: true });
};

export const CreateCodeSigningRequestSchema = BaseCreateApprovalRequestSchema.extend({
  justification: signingJustificationSchema().nullable().optional(),
  requestData: CodeSigningPolicyRequestDataSchema.extend({
    justification: signingJustificationSchema().optional(),
    scope: CodeSigningScopeInputSchema.optional()
  })
}).transform((body) => {
  const justification = body.justification || body.requestData.justification || undefined;
  return { ...body, justification, requestData: { ...body.requestData, justification } };
});

export const CodeSigningRequestGrantSchema = BaseApprovalRequestGrantSchema.extend({
  attributes: z.object({
    signerId: z.string().uuid(),
    signerName: z.string(),
    maxSignings: z.number().int().positive().optional(),
    windowStart: z.string().datetime().optional(),
    scope: CodeSigningScopeSchema.optional()
  })
});
