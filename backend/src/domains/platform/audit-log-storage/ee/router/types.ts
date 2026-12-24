import type { TTelemetryRecorder } from "@app/domains/lib/telemetry";
import type { TAuditLogRecorderService } from "@app/domains/platform/audit-log-core/ce/module";

import type { TAuditLogAiFilterService } from "../services/audit-log-ai-filter/service";
import type { TAuditLogQueryService } from "../services/audit-log-query/service";
import type { TAuditLogSettingsService } from "../services/audit-log-settings/service";
import type { TAuditLogStorageService } from "../services/audit-log-storage/service";
import type { TAuditLogStreamsService } from "../services/audit-log-streams/service";

// What the routes need, handed in where the routers are mounted. Routes never read from server.services.
export type TAuditLogStreamRouterServices = {
  auditLogStreamsService: TAuditLogStreamsService;
  auditLogRecorderService: TAuditLogRecorderService;
  telemetry: TTelemetryRecorder;
};

export type TAuditLogRouterServices = {
  auditLogQueryService: TAuditLogQueryService;
  auditLogSettingsService: TAuditLogSettingsService;
  auditLogStorageService: TAuditLogStorageService;
  auditLogRecorderService: TAuditLogRecorderService;
  telemetry: TTelemetryRecorder;
};

export type TAuditLogAiFilterRouterServices = {
  auditLogAiFilterService: TAuditLogAiFilterService;
};
