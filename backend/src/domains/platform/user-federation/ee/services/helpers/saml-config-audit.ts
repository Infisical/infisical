import { sanitizeUrlForLog } from "@app/lib/logger/sanitize-url";

import { TSamlConfigAuditFields } from "../../models/sso-config-fields";

// The entry point can carry tokens in its path or query
export const sanitizeSamlConfigAuditFields = <T extends Partial<TSamlConfigAuditFields>>(fields: T): T =>
  fields.entryPoint ? { ...fields, entryPoint: sanitizeUrlForLog(fields.entryPoint) } : fields;
