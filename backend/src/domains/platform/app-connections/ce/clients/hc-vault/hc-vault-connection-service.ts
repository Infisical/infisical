import { TActorContext } from "@app/domains/lib/actor-context";
import { TGatewayConnectionService, TGatewayRoutingService } from "@app/domains/platform/gateway/ce/module";
import { logger } from "@app/lib/logger";
import { KvVersion } from "@app/services/external-migration/external-migration-types";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { THCVaultConnection } from "../../models/providers/hc-vault/hc-vault-connection-types";
import { listHCVaultMounts } from "./hc-vault-connection-fns";

type TGetAppConnectionFunc = (
  app: AppConnectionProvider,
  connectionId: string,
  actor: TActorContext
) => Promise<THCVaultConnection>;

export class HcVaultConnectionService {
  constructor(
    private readonly getAppConnection: TGetAppConnectionFunc,
    private readonly gatewayConnectionService: Pick<
      TGatewayConnectionService,
      "getPlatformConnectionDetailsByGatewayId" | "withProxy"
    >,
    private readonly gatewayRoutingService: Pick<TGatewayRoutingService, "resolveEffectiveGatewayId">
  ) {}

  async listMounts(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection(AppConnectionProvider.HCVault, connectionId, actor);
    const effectiveGatewayId = await this.gatewayRoutingService.resolveEffectiveGatewayId({
      gatewayId: appConnection.gatewayId,
      gatewayPoolId: appConnection.gatewayPoolId
    });
    const resolvedConnection = { ...appConnection, gatewayId: effectiveGatewayId, gatewayPoolId: null };

    try {
      const mounts = await listHCVaultMounts(resolvedConnection, this.gatewayConnectionService);
      // Filter for KV mounts (v1 and v2) and extract just the paths
      return mounts
        .filter((mount) => mount.type === "kv" && (mount.version === KvVersion.V2 || mount.version === KvVersion.V1))
        .map((mount) => mount.path);
    } catch (error) {
      logger.error(error, "Failed to establish connection with Hashicorp Vault");
      return [];
    }
  }
}
