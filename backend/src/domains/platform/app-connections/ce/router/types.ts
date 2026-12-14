import type { TTelemetryRecorder } from "@app/domains/lib/telemetry";
import type { TAuditLogRecorderService } from "@app/domains/platform/audit-log/ce/module";

import type { ConnectionProviderRegistry } from "../clients/connection-provider-registry";
import type { TProviderConnectionServices } from "../clients/provider-connection-services";
import type { TAppConnectionsService } from "../services/app-connections/service";
import type { TConnectionAccessService } from "../services/connection-access/service";

export type TAppConnectionRouterServices = {
  appConnectionsService: TAppConnectionsService;
  connectionAccessService: Pick<TConnectionAccessService, "listAvailable">;
  providers: TProviderConnectionServices;
  providerRegistry: Pick<ConnectionProviderRegistry, "listOptions">;
  auditLogRecorderService: Pick<TAuditLogRecorderService, "record">;
  telemetry: TTelemetryRecorder;
};
