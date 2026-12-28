import { sanitizeUrlForLog } from "@app/lib/logger/sanitize-url";

// The server URL can carry credentials in its userinfo or query
export const sanitizeLdapConfigAuditFields = <T extends object & { url?: string }>(fields: T): T =>
  fields.url ? { ...fields, url: sanitizeUrlForLog(fields.url) } : fields;
