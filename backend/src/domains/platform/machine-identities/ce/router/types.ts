import type { TTelemetryRecorder } from "@app/domains/lib/telemetry";
import type { TAuditLogRecorderService } from "@app/domains/platform/audit-log/ce/module";

import type { TIdentityService, TProjectIdentityService } from "../services/dependencies";

// Routes get these at mount, never from server.services.
export type TMachineIdentitiesRouterDeps = {
  identityService: TIdentityService;
  projectIdentityService: TProjectIdentityService;
  auditLogRecorderService: TAuditLogRecorderService;
  telemetry: TTelemetryRecorder;
};
