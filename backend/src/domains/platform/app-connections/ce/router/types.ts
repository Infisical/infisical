import type { TTelemetryRecorder } from "@app/domains/lib/telemetry";
import type { TAuditLogRecorderService } from "@app/domains/platform/audit-log-core/ce/module";

import type { ConnectionProviderRegistry } from "../clients/connection-provider-registry";
import type { TProviderLookups } from "../clients/provider-lookups";
import type { TAppConnectionsService } from "../services/app-connections/service";
import type { TConnectionAccessService } from "../services/connection-access/service";

export type TAppConnectionRouterServices = {
  appConnectionsService: TAppConnectionsService;
  connectionAccessService: TConnectionAccessService;
  providers: TProviderLookups;
  providerRegistry: Pick<ConnectionProviderRegistry, "listOptions">;
  auditLogRecorderService: TAuditLogRecorderService;
  telemetry: TTelemetryRecorder;
};
