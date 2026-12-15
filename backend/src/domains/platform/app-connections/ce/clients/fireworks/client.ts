import { AuthenticationRefusedError } from "@app/domains/lib/errors";
import { request } from "@app/lib/config/request";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { FireworksConnectionMethod } from "../../models/providers/fireworks/fireworks-connection-enums";
import { TFireworksConnectionConfig } from "../../models/providers/fireworks/fireworks-connection-types";

export const FIREWORKS_API_BASE_URL = "https://api.fireworks.ai";

export const fireworksConnectionOption = () => {
  return {
    name: "Fireworks" as const,
    app: AppConnectionProvider.Fireworks as const,
    methods: Object.values(FireworksConnectionMethod) as [FireworksConnectionMethod.ApiKey]
  };
};

export type TFireworksUser = {
  name: string;
  displayName: string;
  email: string;
  role: string;
  serviceAccount: boolean;
  state: string;
};

/** Talks to the Fireworks API with one connection's API key and account. */
export class FireworksClient {
  constructor(private readonly connection: Pick<TFireworksConnectionConfig, "credentials">) {}

  async validateCredentials() {
    const { apiKey, accountId } = this.connection.credentials;

    try {
      await request.get(`${FIREWORKS_API_BASE_URL}/v1/accounts/${encodeURIComponent(accountId)}`, {
        headers: {
          Authorization: `Bearer ${apiKey}`
        },
        validateStatus: (status) => status === 200
      });
    } catch {
      throw new AuthenticationRefusedError({
        message: "Unable to validate connection: invalid API key or account ID"
      });
    }

    return this.connection.credentials;
  }

  async listUsers() {
    const { apiKey, accountId } = this.connection.credentials;

    const { data } = await request.get<{ users: TFireworksUser[] }>(
      `${FIREWORKS_API_BASE_URL}/v1/accounts/${encodeURIComponent(accountId)}/users`,
      {
        headers: {
          Authorization: `Bearer ${apiKey}`
        },
        params: {
          pageSize: 200,
          filter: "service_account=true"
        }
      }
    );

    return (data.users ?? []).filter((u) => u.serviceAccount);
  }
}
