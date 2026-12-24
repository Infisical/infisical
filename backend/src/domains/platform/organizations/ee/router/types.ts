import { TTelemetryRecorder } from "@app/domains/lib/telemetry";
import type { TAuditLogRecorderService } from "@app/domains/platform/audit-log-core/ce/module";

import { TEmailDomainService } from "../services/email-domains/service";

// Passed in at mount. Routes never read from server.services.
export type TEmailDomainRouterDeps = {
  auditLogRecorderService: TAuditLogRecorderService;
  telemetry: TTelemetryRecorder;
  emailDomainService: TEmailDomainService;
};
