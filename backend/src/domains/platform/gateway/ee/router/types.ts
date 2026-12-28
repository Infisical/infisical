import { TActorContext } from "@app/domains/lib/actor-context";
import { TTelemetryRecorder } from "@app/domains/lib/telemetry";
import type { TAuditLogRecorderService } from "@app/domains/platform/audit-log-core/ce/module";
import type { TActorContextService } from "@app/domains/platform/organizations/ce/module";
import type { TSettableAuthMethod } from "@app/domains/platform/resource-auth/ce/module";

import { TGatewayLoginService } from "../services/gateway-login/service";
import { TGatewayPoolService } from "../services/gateway-pools/service";
import { TGatewayService } from "../services/gateways/service";
import { TCliRelease } from "../services/helpers/cli-release-version";
import { TRelayService } from "../services/relays/service";

// What the routes need, handed in where the routers are mounted. Routes never read from server.services.
export type TGatewayRouterRecorderDeps = {
  auditLogRecorderService: TAuditLogRecorderService;
};

export type TGatewayRouterAuditDeps = TGatewayRouterRecorderDeps & {
  // Login routes have no request actor: their audits are recorded on a system context for the resource's org. The
  // builder exists only once the server's services do, so it is read per call.
  actorContextService: Pick<TActorContextService<TActorContext>, "system">;
};

// Login telemetry is keyed by the resource (`gateway-<id>`), not the request's actor. Fire and forget.
export type TResourceLoginTelemetry = {
  recordLogin(input: {
    resourceType: "gateway";
    resourceId: string;
    orgId: string;
    method: `${TSettableAuthMethod}`;
  }): void;
};

// The Infisical CLI releases the instance's update check last read, to recommend gateway updates. Never throws.
export type TCliReleaseReader = {
  getCliReleases(): Promise<TCliRelease[]>;
};

export type TGatewayV2RouterDeps = TGatewayRouterRecorderDeps & {
  gatewayService: TGatewayService;
  cliReleaseReader: TCliReleaseReader;
};

export type TGatewayV3RouterDeps = TGatewayRouterAuditDeps & {
  gatewayService: TGatewayService;
  gatewayLoginService: TGatewayLoginService;
  telemetry: TTelemetryRecorder;
  loginTelemetry: TResourceLoginTelemetry;
  cliReleaseReader: TCliReleaseReader;
};

export type TGatewayPoolRouterDeps = TGatewayRouterRecorderDeps & {
  gatewayPoolService: TGatewayPoolService;
};

export type TRelayV1RouterDeps = TGatewayRouterRecorderDeps & {
  relayService: TRelayService;
};

export type TRelayV2RouterDeps = TGatewayRouterAuditDeps & {
  relayService: TRelayService;
  gatewayLoginService: TGatewayLoginService;
};
