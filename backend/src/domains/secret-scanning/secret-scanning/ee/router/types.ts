import type { TTelemetryRecorder } from "@app/domains/lib/telemetry";
import type { TAuditLogRecorderService } from "@app/domains/platform/audit-log-core/ce/module";
import type { TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";

import type { TDataSourcesService } from "../services/data-sources/service";
import type { TFindingsService } from "../services/findings/service";
import type { TProviderEventsService } from "../services/provider-events/service";
import type { TResourcesService } from "../services/resources/service";
import type { TScanConfigService } from "../services/scan-config/service";
import type { TScansService } from "../services/scans/service";

export type TSecretScanningRouterServices = {
  dataSourcesService: TDataSourcesService;
  resourcesService: TResourcesService;
  scansService: TScansService;
  findingsService: TFindingsService;
  scanConfigService: TScanConfigService;
  auditLogRecorderService: TAuditLogRecorderService;
  telemetry: TTelemetryRecorder;
};

export type TSecretScanningWebhookRouterServices = {
  providerEventsService: TProviderEventsService;
  instanceConfigService: Pick<TInstanceConfigService, "getOverridableEnv">;
};
