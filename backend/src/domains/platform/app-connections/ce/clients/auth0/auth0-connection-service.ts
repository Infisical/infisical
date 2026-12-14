import { TActorContext } from "@app/domains/lib/actor-context";
import { TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import { blockLocalAndPrivateIpAddresses, safeRequest } from "@app/lib/validator";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import {
  TAuth0Connection,
  TAuth0ListClient,
  TAuth0ListClientsResponse
} from "../../models/providers/auth0/auth0-connection-types";
import { TRefreshedCredentialsWriter } from "../../services/dependencies";
import { getAuth0ConnectionAccessToken } from "./auth0-connection-fns";

type TGetAppConnectionFunc = (
  app: AppConnectionProvider,
  connectionId: string,
  actor: TActorContext
) => Promise<TAuth0Connection>;

const listAuth0Clients = async (
  appConnection: TAuth0Connection,
  connectionAccessService: TRefreshedCredentialsWriter,
  kmsDataKeyService: TKmsDataKeyService
) => {
  const accessToken = await getAuth0ConnectionAccessToken(appConnection, connectionAccessService, kmsDataKeyService);

  const { audience, clientId: connectionClientId } = appConnection.credentials;
  await blockLocalAndPrivateIpAddresses(audience);

  const clients: TAuth0ListClient[] = [];
  let hasMore = true;
  let page = 0;

  while (hasMore) {
    // eslint-disable-next-line no-await-in-loop
    const { data: clientsPage } = await safeRequest.get<TAuth0ListClientsResponse>(`${audience}clients`, {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Accept-Encoding": "application/json"
      },
      params: {
        include_totals: true,
        per_page: 100,
        page
      }
    });

    clients.push(...clientsPage.clients);
    page += 1;
    hasMore = clientsPage.total > clients.length;
  }

  return (
    clients.filter((client) => client.client_id !== connectionClientId && client.name !== "All Applications") ?? []
  );
};

export class Auth0ConnectionService {
  constructor(
    private readonly getAppConnection: TGetAppConnectionFunc,
    private readonly connectionAccessService: TRefreshedCredentialsWriter,
    private readonly kmsDataKeyService: TKmsDataKeyService
  ) {}

  async listClients(connectionId: string, actor: TActorContext) {
    const appConnection = await this.getAppConnection(AppConnectionProvider.Auth0, connectionId, actor);

    const clients = await listAuth0Clients(appConnection, this.connectionAccessService, this.kmsDataKeyService);

    return clients.map((client) => ({ id: client.client_id, name: client.name }));
  }
}
