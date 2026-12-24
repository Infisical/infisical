import type { TTelemetryRecorder } from "@app/domains/lib/telemetry";
import type { TAuditLogRecorderService } from "@app/domains/platform/audit-log-core/ce/module";

import { TAlertChannelTestService } from "../services/alert-channel-test/service";
import { TAlertService } from "../services/alerts/service";

// What the routes need, handed in where the router is mounted.
export type TAlertingRouterDeps = {
  alertService: TAlertService;
  alertChannelTestService: TAlertChannelTestService;
  auditLogRecorderService: TAuditLogRecorderService;
  telemetry: TTelemetryRecorder;
};
