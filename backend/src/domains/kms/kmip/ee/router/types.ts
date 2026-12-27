import { TActorContext } from "@app/domains/lib/actor-context";
import { TTelemetryRecorder } from "@app/domains/lib/telemetry";
import type { TAuditLogRecorderService } from "@app/domains/platform/audit-log-core/ce/module";
import type { TActorContextService } from "@app/domains/platform/organizations/ce/module";

import { TKmipClientService } from "../services/kmip-clients/service";
import { TKmipOperationService } from "../services/kmip-operations/service";
import { TKmipServerLoginService } from "../services/kmip-server-login/service";
import { TKmipServerService } from "../services/kmip-servers/service";

// What the routes need, handed in where the routers are mounted. Routes never read from server.services.
export type TKmipRouterRecorderDeps = {
  auditLogRecorderService: TAuditLogRecorderService;
};

export type TKmipClientRouterDeps = TKmipRouterRecorderDeps & {
  kmipClientService: TKmipClientService;
  telemetry: TTelemetryRecorder;
};

export type TKmipSpecRouterDeps = TKmipRouterRecorderDeps & {
  kmipOperationService: TKmipOperationService;
};

export type TKmipServerRegistrationRouterDeps = TKmipRouterRecorderDeps & {
  kmipServerService: TKmipServerService;
};

export type TKmipServerRouterDeps = TKmipServerRegistrationRouterDeps & {
  kmipServerLoginService: TKmipServerLoginService;
  // Login has no request actor: its audits are recorded on a system context for the server's org. The builder exists
  // only once the server's services do, so it is read per call.
  actorContextService: Pick<TActorContextService<TActorContext>, "system">;
};
