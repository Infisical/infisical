import { TActorContext } from "@app/domains/lib/actor-context";
import { RuleViolationError } from "@app/domains/lib/errors";
import { logger } from "@app/lib/logger";
import { TOidcIssuerServiceFactory } from "@app/services/oidc-issuer/oidc-issuer-service";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TAzureDnsConnection } from "../../models/providers/azure-dns/azure-dns-connection-types";
import { TConnectAppConnection } from "../../services/dependencies";
import { AzureDnsClient } from "./client";

/** What the Azure DNS connection routes look up, as the actor. */
export class AzureDnsLookups {
  constructor(
    private readonly getAppConnection: TConnectAppConnection,
    private readonly oidcIssuerService: Pick<TOidcIssuerServiceFactory, "signToken">
  ) {}

  async listZones(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection<TAzureDnsConnection>(
      AppConnectionProvider.AzureDNS,
      connectionId,
      actor
    );
    try {
      const zones = await new AzureDnsClient(appConnection, this.oidcIssuerService).listZones();
      return zones;
    } catch (error) {
      logger.error(error, `Failed to list Azure DNS zones for Azure DNS connection [connectionId=${connectionId}]`);
      throw new RuleViolationError({
        message: `Failed to list Azure DNS zones: ${error instanceof Error ? error.message : "Unknown error"}`
      });
    }
  }
}
