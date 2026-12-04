import { TActorContext } from "@app/domains/lib/actor-context";
import { TGatewayConnectionService, TGatewayRoutingService } from "@app/domains/platform/gateway/ce/module";
import { logger } from "@app/lib/logger";
import { KvVersion } from "@app/services/external-migration/external-migration-types";

import { AppConnection } from "../app-connection-enums";
import { listHCVaultMounts } from "./hc-vault-connection-fns";
import { THCVaultConnection } from "./hc-vault-connection-types";

type TGetAppConnectionFunc = (
  app: AppConnection,
  connectionId: string,
  actor: TActorContext
) => Promise<THCVaultConnection>;

export const hcVaultConnectionService = (
  getAppConnection: TGetAppConnectionFunc,
  gatewayConnectionService: Pick<TGatewayConnectionService, "getPlatformConnectionDetailsByGatewayId" | "withProxy">,
  gatewayRoutingService: Pick<TGatewayRoutingService, "resolveEffectiveGatewayId">
) => {
  const listMounts = async (connectionId: string, actor: TActorContext) => {
    const appConnection = await getAppConnection(AppConnection.HCVault, connectionId, actor);
    const effectiveGatewayId = await gatewayRoutingService.resolveEffectiveGatewayId({
      gatewayId: appConnection.gatewayId,
      gatewayPoolId: appConnection.gatewayPoolId
    });
    const resolvedConnection = { ...appConnection, gatewayId: effectiveGatewayId, gatewayPoolId: null };

    try {
      const mounts = await listHCVaultMounts(resolvedConnection, gatewayConnectionService);
      // Filter for KV mounts (v1 and v2) and extract just the paths
      return mounts
        .filter((mount) => mount.type === "kv" && (mount.version === KvVersion.V2 || mount.version === KvVersion.V1))
        .map((mount) => mount.path);
    } catch (error) {
      logger.error(error, "Failed to establish connection with Hashicorp Vault");
      return [];
    }
  };

  return {
    listMounts
  };
};
