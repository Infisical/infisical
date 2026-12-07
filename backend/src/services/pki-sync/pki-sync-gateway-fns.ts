import { TGatewayRoutingService } from "@app/domains/platform/gateway/ce/module";

type TGatewayBinding = {
  connection: { gatewayId?: string | null; gatewayPoolId?: string | null };
};

// The gateway named on the connection, or whichever one its pool hands out.
export const resolveEffectiveSyncGatewayId = async (
  pkiSync: TGatewayBinding,
  gatewayRoutingService?: Pick<TGatewayRoutingService, "resolveEffectiveGatewayId">
): Promise<string | null> => {
  if (!gatewayRoutingService) return pkiSync.connection.gatewayId ?? null;

  return gatewayRoutingService.resolveEffectiveGatewayId({
    gatewayId: pkiSync.connection.gatewayId,
    gatewayPoolId: pkiSync.connection.gatewayPoolId
  });
};
