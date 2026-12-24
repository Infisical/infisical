import type { TAuditLogRecorderService } from "@app/domains/platform/audit-log-core/ce/module";

import { TAuthTemplateService } from "../services/auth-templates/service";

// What the routes need, handed in where the router is mounted. Routes never read from server.services.
export type TIdentityTemplateRouterDeps = {
  authTemplateService: TAuthTemplateService;
  auditLogRecorderService: TAuditLogRecorderService;
};
