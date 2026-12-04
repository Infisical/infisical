import { registerGatewayPoolRouter, registerRelayV1Router, TDomains } from "@app/domains/domains";

import { buildGatewayRouterDeps } from "../gateway-router-deps";

export const registerGatewayV1Routers = async (server: FastifyZodProvider, domains: TDomains) => {
  const { auditLogRecorderService, actorContextService, gatewayPoolService, relayService } = buildGatewayRouterDeps(
    server,
    domains
  );

  await server.register(registerGatewayPoolRouter, {
    prefix: "/gateway-pools",
    auditLogRecorderService,
    actorContextService,
    gatewayPoolService
  });
  await server.register(registerRelayV1Router, {
    prefix: "/relays",
    auditLogRecorderService,
    actorContextService,
    relayService
  });
};
