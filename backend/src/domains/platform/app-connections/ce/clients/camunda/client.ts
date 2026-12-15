import { RuleViolationError } from "@app/domains/lib/errors";
import { request } from "@app/lib/config/request";
import { IntegrationUrls } from "@app/services/integration-auth/integration-list";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { CamundaConnectionMethod } from "../../models/providers/camunda/camunda-connection-enums";
import {
  TAuthorizeCamundaConnection,
  TCamundaConnection,
  TCamundaConnectionConfig,
  TCamundaListClustersResponse
} from "../../models/providers/camunda/camunda-connection-types";
import { TRefreshedCredentialsWriter } from "../../services/dependencies";

export const camundaConnectionOption = () => {
  return {
    name: "Camunda" as const,
    app: AppConnectionProvider.Camunda as const,
    methods: Object.values(CamundaConnectionMethod) as [CamundaConnectionMethod.ClientCredentials]
  };
};

const authorizeCamundaConnection = async ({
  clientId,
  clientSecret
}: Pick<TCamundaConnection["credentials"], "clientId" | "clientSecret">) => {
  const { data } = await request.post<TAuthorizeCamundaConnection>(
    IntegrationUrls.CAMUNDA_TOKEN_URL,
    {
      grant_type: "client_credentials",
      client_id: clientId,
      client_secret: clientSecret,
      audience: "api.cloud.camunda.io"
    },
    {
      headers: {
        "Content-Type": "application/json"
      }
    }
  );

  return { accessToken: data.access_token, expiresAt: data.expires_in * 1000 + Date.now() };
};

/** Talks to Camunda SaaS as one connection, refreshing and saving its access token. */
export class CamundaClient {
  constructor(connection: TCamundaConnection, connectionAccessService: TRefreshedCredentialsWriter);

  constructor(connection: TCamundaConnectionConfig);

  constructor(
    private readonly connection: TCamundaConnection | TCamundaConnectionConfig,
    private readonly connectionAccessService?: TRefreshedCredentialsWriter
  ) {}

  async getAccessToken() {
    const { id, credentials } = this.connection as TCamundaConnection;
    const { clientSecret, clientId, accessToken, expiresAt } = credentials;

    // get new token if less than 30 seconds from expiry
    if (Date.now() < expiresAt - 30_000) {
      return accessToken;
    }

    const authData = await authorizeCamundaConnection({ clientId, clientSecret });

    const updatedCredentials: TCamundaConnection["credentials"] = {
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
      const { accessToken, expiresAt } = await authorizeCamundaConnection(this.connection.credentials);

      return {
        ...credentials,
        accessToken,
        expiresAt
      };
    } catch (e: unknown) {
      throw new RuleViolationError({
        message: "Unable to validate connection: verify credentials"
      });
    }
  }

  async listClusters() {
    const accessToken = await this.getAccessToken();

    const { data } = await request.get<TCamundaListClustersResponse>(`${IntegrationUrls.CAMUNDA_API_URL}/clusters`, {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Accept-Encoding": "application/json"
      }
    });

    return data ?? [];
  }
}
