import { registerGatewayV2Router, registerRelayV2Router, TDomains } from "@app/domains/domains";

import { buildGatewayRouterDeps } from "../gateway-router-deps";

export const registerGatewayV2Routers = async (server: FastifyZodProvider, domains: TDomains) => {
  const {
    auditLogRecorderService,
    actorContextService,
    cliReleaseReader,
    gatewayService,
    gatewayLoginService,
    relayService
  } = buildGatewayRouterDeps(server, domains);

  await server.register(registerGatewayV2Router, {
    prefix: "/gateways",
    auditLogRecorderService,
    cliReleaseReader,
    gatewayService
  });
  await server.register(registerRelayV2Router, {
    prefix: "/relays",
    auditLogRecorderService,
    actorContextService,
    relayService,
    gatewayLoginService
  });
};
