import { sanitizeUrlForLog } from "@app/lib/logger/sanitize-url";

const OIDC_CONFIG_AUDIT_URL_FIELDS = [
  "discoveryURL",
  "issuer",
  "authorizationEndpoint",
  "jwksUri",
  "tokenEndpoint",
  "userinfoEndpoint"
] as const;

type TOidcConfigAuditUrlField = (typeof OIDC_CONFIG_AUDIT_URL_FIELDS)[number];

// An endpoint URL can carry credentials in its userinfo or query
export const sanitizeOidcConfigAuditUrls = <T extends Partial<Record<TOidcConfigAuditUrlField, string | null>>>(
  fields: T
): T => ({
  ...fields,
  ...Object.fromEntries(
    OIDC_CONFIG_AUDIT_URL_FIELDS.filter((field) => fields[field]).map((field) => [
      field,
      sanitizeUrlForLog(fields[field] as string)
    ])
  )
});
