import { z } from "zod";

import {
  formatCommaSeparatedPolicyValues,
  policyClaimsRecordSchema
} from "@app/services/identity/identity-auth-policy-values";

export const formatOidcAudiences = formatCommaSeparatedPolicyValues;

export const validateOidcAuthAudiencesField = z.string().trim().max(255).default("").transform(formatOidcAudiences);

// no default so a template attach can tell "caller supplied audiences" apart from
// "field omitted"; the service defaults the custom path to ""
export const validateOidcAuthAudiencesFieldOptional = z
  .string()
  .trim()
  .max(255)
  .transform(formatOidcAudiences)
  .optional();

export const validateOidcBoundClaimsField = policyClaimsRecordSchema;

// fields the linked auth template owns on an identity's OIDC auth; both the attach
// and update routes reject them so the two endpoints cannot drift apart
export const TEMPLATE_MANAGED_OIDC_AUTH_FIELDS = [
  "oidcDiscoveryUrl",
  "boundIssuer",
  "boundAudiences",
  "caCert"
] as const;

export const rejectTemplateManagedOidcFields = (data: Record<string, unknown>, ctx: z.RefinementCtx) => {
  TEMPLATE_MANAGED_OIDC_AUTH_FIELDS.forEach((field) => {
    if (data[field] !== undefined) {
      ctx.addIssue({
        path: [field],
        code: z.ZodIssueCode.custom,
        message: `${field} is managed by the auth template and cannot be provided`
      });
    }
  });
};
