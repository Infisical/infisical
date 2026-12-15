import { TActorContext } from "@app/domains/lib/actor-context";
import { TGatewayConnectionService, TGatewayRoutingService } from "@app/domains/platform/gateway/ce/module";
import { BadRequestError } from "@app/lib/errors";
import { AppConnection } from "@app/services/app-connection/app-connection-enums";

import {
  describePanOsError,
  isPanorama,
  listCertificatesWithPrivateKey,
  listPanoramaTemplates,
  listSslTlsServiceProfiles,
  TPanOsClient,
  withPanOsClient
} from "./palo-alto-networks-connection-fns";
import { TPaloAltoNetworksConnection } from "./palo-alto-networks-connection-types";

type TGetAppConnectionFunc = (
  app: AppConnection,
  connectionId: string,
  actor: TActorContext
) => Promise<TPaloAltoNetworksConnection>;

export const paloAltoNetworksConnectionService = (
  getAppConnection: TGetAppConnectionFunc,
  gatewayConnectionService?: Pick<TGatewayConnectionService, "getPlatformConnectionDetailsByGatewayId" | "withProxy">,
  gatewayRoutingService?: Pick<TGatewayRoutingService, "resolveEffectiveGatewayId">
) => {
  const withClient = async <T>(
    connectionId: string,
    actor: TActorContext,
    resourceLabel: string,
    operation: (client: TPanOsClient) => Promise<T>
  ): Promise<T> => {
    const appConnection = await getAppConnection(AppConnection.PaloAltoNetworks, connectionId, actor);
    try {
      return await withPanOsClient(appConnection, { gatewayConnectionService, gatewayRoutingService }, operation);
    } catch (error) {
      throw new BadRequestError({
        message: `Failed to list ${resourceLabel} for Palo Alto Networks connection '${appConnection.name}': ${describePanOsError(error)}`
      });
    }
  };

  const listTemplates = async ({ connectionId }: { connectionId: string }, actor: TActorContext) =>
    withClient(connectionId, actor, "templates", async (client) => {
      if (!(await isPanorama(client))) return { isPanorama: false, templates: [] };
      return { isPanorama: true, templates: await listPanoramaTemplates(client) };
    });

  const listProfiles = async (
    { connectionId, template }: { connectionId: string; template?: string },
    actor: TActorContext
  ) =>
    withClient(connectionId, actor, "SSL/TLS service profiles", (client) =>
      listSslTlsServiceProfiles(client, template)
    );

  const listCertificates = async (
    { connectionId, template }: { connectionId: string; template?: string },
    actor: TActorContext
  ) => withClient(connectionId, actor, "certificates", (client) => listCertificatesWithPrivateKey(client, template));

  return { listTemplates, listSslTlsServiceProfiles: listProfiles, listCertificates };
};
