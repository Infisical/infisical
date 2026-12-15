import { RuleViolationError } from "@app/domains/lib/errors";
import { removeTrailingSlash } from "@app/lib/fn";
import { blockLocalAndPrivateIpAddresses, safeRequest } from "@app/lib/validator";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { Auth0ConnectionMethod } from "../../models/providers/auth0/auth0-connection-enums";
import {
  TAuth0AccessTokenResponse,
  TAuth0Connection,
  TAuth0ConnectionConfig,
  TAuth0ListClient,
  TAuth0ListClientsResponse
} from "../../models/providers/auth0/auth0-connection-types";
import { TRefreshedCredentialsWriter } from "../../services/dependencies";

export const auth0ConnectionOption = () => {
  return {
    name: "Auth0" as const,
    app: AppConnectionProvider.Auth0 as const,
    methods: Object.values(Auth0ConnectionMethod) as [Auth0ConnectionMethod.ClientCredentials]
  };
};

const authorizeAuth0Connection = async ({
  clientId,
  clientSecret,
  domain,
  audience
}: TAuth0ConnectionConfig["credentials"]) => {
  const instanceUrl = domain.startsWith("http") ? domain : `https://${domain}`;
  await blockLocalAndPrivateIpAddresses(instanceUrl);

  const { data } = await safeRequest.request<TAuth0AccessTokenResponse>({
    method: "POST",
    url: `${removeTrailingSlash(instanceUrl)}/oauth/token`,
    headers: { "content-type": "application/x-www-form-urlencoded" },
    data: new URLSearchParams({
      grant_type: "client_credentials", // this will need to be resolved if we support methods other than client credentials
      client_id: clientId,
      client_secret: clientSecret,
      audience
    })
  });

  if (data.token_type !== "Bearer") {
    throw new Error(`Unhandled token type: ${data.token_type}`);
  }

  return {
    accessToken: data.access_token,
    // cap token lifespan to 10 minutes
    expiresAt: Math.min(data.expires_in * 1000, 600000) + Date.now()
  };
};

/** Talks to an Auth0 tenant's Management API as one connection, refreshing and saving its access token. */
export class Auth0Client {
  constructor(connection: TAuth0Connection, connectionAccessService: TRefreshedCredentialsWriter);

  constructor(connection: TAuth0ConnectionConfig);

  constructor(
    private readonly connection: TAuth0Connection | TAuth0ConnectionConfig,
    private readonly connectionAccessService?: TRefreshedCredentialsWriter
  ) {}

  async getAccessToken() {
    const { id, credentials } = this.connection as TAuth0Connection;
    const { expiresAt, accessToken } = credentials;

    // get new token if expired or less than 5 minutes until expiry
    if (Date.now() < expiresAt - 300000) {
      return accessToken;
    }

    const authData = await authorizeAuth0Connection(credentials);

    const updatedCredentials: TAuth0Connection["credentials"] = {
      ...credentials,
      ...authData
    };

    await (this.connectionAccessService as TRefreshedCredentialsWriter).saveRefreshedCredentials(
      id,
      updatedCredentials
    );

    return authData.accessToken;
  }

  async validateCredentials() {
    const { credentials } = this.connection;
    try {
      const { accessToken, expiresAt } = await authorizeAuth0Connection(credentials);

      return {
        ...credentials,
        accessToken,
        expiresAt
      };
    } catch (e: unknown) {
      throw new RuleViolationError({
        message: (e as Error).message ?? "Unable to validate connection: verify credentials"
      });
    }
  }

  async listClients() {
    const accessToken = await this.getAccessToken();

    const { audience, clientId: connectionClientId } = this.connection.credentials;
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
  }
}
