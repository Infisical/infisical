import type { TTelemetryRecorder } from "@app/domains/lib/telemetry";
import type { TAuditLogRecorderService } from "@app/domains/platform/audit-log/ce/module";

import type { TAuditLogStreamsService } from "../services/audit-log-streams/service";

// What the routes need, handed in where the routers are mounted. Routes never read from server.services.
export type TAuditLogStreamRouterDeps = {
  auditLogStreamsService: TAuditLogStreamsService;
  auditLogRecorderService: TAuditLogRecorderService;
  telemetry: TTelemetryRecorder;
};
