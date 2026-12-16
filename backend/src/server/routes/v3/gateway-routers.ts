import { registerGatewayV3Router, TDomains } from "@app/domains/domains";

import { buildGatewayRouterDeps } from "../gateway-router-deps";

export const registerGatewayV3Routers = async (server: FastifyZodProvider, domains: TDomains) => {
  const {
    auditLogRecorderService,
    actorContextService,
    telemetry,
    loginTelemetry,
    cliReleaseReader,
    gatewayService,
    gatewayLoginService
  } = buildGatewayRouterDeps(server, domains);

  await server.register(registerGatewayV3Router, {
    prefix: "/gateways",
    auditLogRecorderService,
    actorContextService,
    telemetry,
    loginTelemetry,
    cliReleaseReader,
    gatewayService,
    gatewayLoginService
  });
};
