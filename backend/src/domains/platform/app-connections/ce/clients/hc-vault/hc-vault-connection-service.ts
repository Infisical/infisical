import { TActorContext } from "@app/domains/lib/actor-context";
import { TGatewayPoolServiceFactory } from "@app/ee/services/gateway-pool/gateway-pool-service";
import { TGatewayV2ServiceFactory } from "@app/ee/services/gateway-v2/gateway-v2-service";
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
    private readonly gatewayV2Service: Pick<TGatewayV2ServiceFactory, "getPlatformConnectionDetailsByGatewayId">,
    private readonly gatewayPoolService: Pick<TGatewayPoolServiceFactory, "resolveEffectiveGatewayId">
  ) {}

  async listMounts(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection(AppConnectionProvider.HCVault, connectionId, actor);
    const effectiveGatewayId = await this.gatewayPoolService.resolveEffectiveGatewayId({
      gatewayId: appConnection.gatewayId,
      gatewayPoolId: appConnection.gatewayPoolId
    });
    const resolvedConnection = { ...appConnection, gatewayId: effectiveGatewayId, gatewayPoolId: null };

    try {
      const mounts = await listHCVaultMounts(resolvedConnection, this.gatewayV2Service);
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
