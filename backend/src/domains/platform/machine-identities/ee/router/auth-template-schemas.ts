import { z } from "zod";

import { CharacterType, characterValidator } from "@app/lib/validator/validate-string";

import {
  KubernetesTokenReviewMode,
  TKubernetesConnectionFields,
  validateKubernetesConnectionFields
} from "../../ce/models/kubernetes-auth";
import { formatCommaSeparatedPolicyValues } from "../../ce/models/policy-values";

export const TEMPLATE_VALIDATION_MESSAGES = {
  TEMPLATE_NAME_REQUIRED: "Template name is required",
  TEMPLATE_NAME_MAX_LENGTH: "Template name must be at most 64 characters long",
  TEMPLATE_ID_REQUIRED: "Template ID is required",
  LDAP: {
    URL_REQUIRED: "LDAP URL is required",
    BIND_DN_REQUIRED: "Bind DN is required",
    BIND_PASSWORD_REQUIRED: "Bind password is required",
    SEARCH_BASE_REQUIRED: "Search base is required"
  },
  OIDC: {
    DISCOVERY_URL_REQUIRED: "OIDC discovery URL is required",
    DISCOVERY_URL_WELL_KNOWN_SUFFIX:
      "Remove the /.well-known/openid-configuration suffix from the OIDC discovery URL. Infisical appends it automatically.",
    DISCOVERY_URL_QUERY_OR_FRAGMENT:
      "Remove the query string or fragment from the OIDC discovery URL. Infisical appends /.well-known/openid-configuration to it, which would land inside them.",
    ISSUER_REQUIRED: "Issuer is required"
  }
} as const;

export const TEMPLATE_DELETED_MESSAGE = "Template deleted successfully";

const kubernetesHostSchema = z
  .string()
  .trim()
  .min(1)
  .max(255)
  .refine(
    (val) => {
      if (!val) return true;

      return characterValidator([
        CharacterType.Alphabets,
        CharacterType.Numbers,
        CharacterType.Colon,
        CharacterType.Period,
        CharacterType.ForwardSlash,
        CharacterType.Hyphen
      ])(val);
    },
    {
      message: "Kubernetes host must only contain alphabets, numbers, colons, periods, hyphen, and forward slashes."
    }
  );

const superRefineKubernetesConnectionFields = (fields: TKubernetesConnectionFields, ctx: z.RefinementCtx) => {
  validateKubernetesConnectionFields(fields).forEach((issue) => {
    ctx.addIssue({ path: [issue.path], code: z.ZodIssueCode.custom, message: issue.message });
  });
};

export const ldapTemplateFieldsSchema = z.object({
  url: z.string().min(1, TEMPLATE_VALIDATION_MESSAGES.LDAP.URL_REQUIRED),
  bindDN: z.string().min(1, TEMPLATE_VALIDATION_MESSAGES.LDAP.BIND_DN_REQUIRED),
  bindPass: z.string().min(1, TEMPLATE_VALIDATION_MESSAGES.LDAP.BIND_PASSWORD_REQUIRED),
  searchBase: z.string().min(1, TEMPLATE_VALIDATION_MESSAGES.LDAP.SEARCH_BASE_REQUIRED),
  ldapCaCertificate: z.string().trim().optional()
});

export const kubernetesTemplateFieldsBaseSchema = z.object({
  tokenReviewMode: z
    .nativeEnum(KubernetesTokenReviewMode)
    .default(KubernetesTokenReviewMode.Api)
    .describe("The mode to use for token review. Must be one of: 'api', 'gateway'"),
  kubernetesHost: kubernetesHostSchema
    .nullish()
    .describe("The host string, host:port pair, or URL to the base of the Kubernetes API server"),
  caCert: z
    .string()
    .trim()
    .max(102400)
    .optional()
    .describe("The PEM-encoded CA certificate used to validate the Kubernetes API server's TLS certificate"),
  verifyTlsCertificate: z
    .boolean()
    .optional()
    .describe("Whether to verify the Kubernetes API server's TLS certificate against the configured CA certificate"),
  tokenReviewerJwt: z
    .string()
    .trim()
    .max(65536)
    .optional()
    .describe("Optional JWT token for accessing the Kubernetes TokenReview API"),
  gatewayId: z
    .string()
    .uuid()
    .nullish()
    .describe("The ID of the gateway to use when performing Kubernetes API requests"),
  gatewayPoolId: z
    .string()
    .uuid()
    .nullish()
    .describe("The ID of the gateway pool to use when performing Kubernetes API requests"),
  allowedAudience: z
    .string()
    .trim()
    .max(1000)
    .default("")
    .describe("The optional audience claim that service account JWT tokens must have to authenticate with Infisical")
});

export const kubernetesTemplateFieldsCreateSchema = kubernetesTemplateFieldsBaseSchema.superRefine(
  superRefineKubernetesConnectionFields
);

export const oidcTemplateFieldsSchema = z.object({
  oidcDiscoveryUrl: z
    .string()
    .trim()
    .url()
    .min(1, TEMPLATE_VALIDATION_MESSAGES.OIDC.DISCOVERY_URL_REQUIRED)
    .max(2048)
    // Login appends /.well-known/openid-configuration by string concatenation, so a query or fragment would swallow
    // it and every login would fail.
    .refine((val) => {
      const parsed = new URL(val);
      return !parsed.search && !parsed.hash;
    }, TEMPLATE_VALIDATION_MESSAGES.OIDC.DISCOVERY_URL_QUERY_OR_FRAGMENT)
    // A trailing slash concatenates to a double slash, which providers that route on the exact path (Keycloak realms)
    // answer with a 404. Stripped rather than refused.
    .transform((val) => val.replace(/\/+$/, ""))
    // After the strip, so the trailing-slash spelling is caught too.
    .refine(
      (val) => !val.endsWith("/.well-known/openid-configuration"),
      TEMPLATE_VALIDATION_MESSAGES.OIDC.DISCOVERY_URL_WELL_KNOWN_SUFFIX
    )
    .describe("The URL used to retrieve the OpenID Connect configuration from the identity provider"),
  boundIssuer: z
    .string()
    .trim()
    .min(1, TEMPLATE_VALIDATION_MESSAGES.OIDC.ISSUER_REQUIRED)
    .max(2048)
    .describe("The unique identifier of the identity provider issuing the JWT"),
  boundAudiences: z
    .string()
    .trim()
    .max(2048)
    .default("")
    .transform(formatCommaSeparatedPolicyValues)
    .describe("The comma-separated list of intended recipients that JWT tokens must have in their aud claim"),
  caCert: z
    .string()
    .trim()
    .max(102400)
    .optional()
    .describe("The PEM-encoded CA certificate used to validate the identity provider's TLS certificate")
});

// Each write-only credential is replaced by a presence flag. Rows older releases stored as raw partial LDAP patches
// may lack fields create requires, so the LDAP shape is partial and one such row cannot fail a whole list.
export const ldapTemplateFieldsResponseSchema = ldapTemplateFieldsSchema
  .omit({ bindPass: true })
  .partial()
  .extend({
    hasBindPass: z.boolean().describe("Whether a bind password is stored for this template")
  });

export const kubernetesTemplateFieldsResponseSchema = kubernetesTemplateFieldsBaseSchema
  .omit({ tokenReviewerJwt: true })
  .extend({
    hasTokenReviewerJwt: z.boolean().describe("Whether a token reviewer JWT is stored for this template")
  });

// The normalized fields are plain strings here, so no request-side transform or refinement runs on serialization.
export const oidcTemplateFieldsResponseSchema = oidcTemplateFieldsSchema.extend({
  oidcDiscoveryUrl: z
    .string()
    .describe("The URL used to retrieve the OpenID Connect configuration from the identity provider"),
  boundAudiences: z
    .string()
    .default("")
    .describe("The comma-separated list of intended recipients that JWT tokens must have in their aud claim")
});

// One flat partial rather than a union of per-method partials: zod reports only the first failing branch of a union,
// so every bad value surfaced as an LDAP unrecognized key. The service checks the keys against the template's method.
export const templateFieldsPatchSchema = ldapTemplateFieldsSchema
  .merge(kubernetesTemplateFieldsBaseSchema)
  .merge(oidcTemplateFieldsSchema)
  .extend({
    caCert: oidcTemplateFieldsSchema.shape.caCert.describe(
      "The PEM-encoded CA certificate used to validate the TLS certificate of the Kubernetes API server or identity provider"
    )
  })
  .partial()
  .strict();
