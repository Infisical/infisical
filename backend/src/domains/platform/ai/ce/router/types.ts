import type { TAuditLogRecorderService } from "@app/domains/platform/audit-log-core/ce/module";

import { TOrgAiConfigService } from "../services/org-ai-config/service";

// Passed in at mount. Routes never read from server.services.
export type TOrgAiConfigRouterDeps = {
  orgAiConfigService: TOrgAiConfigService;
  auditLogRecorderService: TAuditLogRecorderService;
};
