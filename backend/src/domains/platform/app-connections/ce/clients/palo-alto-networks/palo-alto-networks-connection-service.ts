import { TActorContext } from "@app/domains/lib/actor-context";
import { RuleViolationError } from "@app/domains/lib/errors";
import { TGatewayConnectionService, TGatewayRoutingService } from "@app/domains/platform/gateway/ce/module";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TPaloAltoNetworksConnection } from "../../models/providers/palo-alto-networks/palo-alto-networks-connection-types";
import {
  describePanOsError,
  isPanorama,
  listCertificatesWithPrivateKey,
  listPanoramaTemplates,
  listSslTlsServiceProfiles,
  TPanOsClient,
  withPanOsClient
} from "./palo-alto-networks-connection-fns";

type TGetAppConnectionFunc = (
  app: AppConnectionProvider,
  connectionId: string,
  actor: TActorContext
) => Promise<TPaloAltoNetworksConnection>;

export class PaloAltoNetworksConnectionService {
  constructor(
    private readonly getAppConnection: TGetAppConnectionFunc,
    private readonly gatewayConnectionService?: Pick<
      TGatewayConnectionService,
      "getPlatformConnectionDetailsByGatewayId" | "withProxy"
    >,
    private readonly gatewayRoutingService?: Pick<TGatewayRoutingService, "resolveEffectiveGatewayId">
  ) {}

  private async withClient<T>(
    connectionId: string,
    actor: TActorContext,
    resourceLabel: string,
    operation: (client: TPanOsClient) => Promise<T>
  ): Promise<T> {
    const appConnection = await this.getAppConnection(AppConnectionProvider.PaloAltoNetworks, connectionId, actor);
    try {
      return await withPanOsClient(
        appConnection,
        { gatewayConnectionService: this.gatewayConnectionService, gatewayRoutingService: this.gatewayRoutingService },
        operation
      );
    } catch (error) {
      throw new RuleViolationError({
        message: `Failed to list ${resourceLabel} for Palo Alto Networks connection '${appConnection.name}': ${describePanOsError(error)}`
      });
    }
  }

  async listTemplates({ connectionId }: { connectionId: string }, actor: TActorContext) {
    return this.withClient(connectionId, actor, "templates", async (client) => {
      if (!(await isPanorama(client))) return { isPanorama: false, templates: [] };
      return { isPanorama: true, templates: await listPanoramaTemplates(client) };
    });
  }

  async listSslTlsServiceProfiles(
    { connectionId, template }: { connectionId: string; template?: string },
    actor: TActorContext
  ) {
    return this.withClient(connectionId, actor, "SSL/TLS service profiles", (client) =>
      listSslTlsServiceProfiles(client, template)
    );
  }

  async listCertificates(
    { connectionId, template }: { connectionId: string; template?: string },
    actor: TActorContext
  ) {
    return this.withClient(connectionId, actor, "certificates", (client) =>
      listCertificatesWithPrivateKey(client, template)
    );
  }
}
