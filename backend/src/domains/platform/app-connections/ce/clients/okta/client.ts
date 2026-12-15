import { AuthenticationRefusedError } from "@app/domains/lib/errors";
import { removeTrailingSlash } from "@app/lib/fn";
import { blockLocalAndPrivateIpAddresses, safeRequest } from "@app/lib/validator";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { OktaConnectionMethod } from "../../models/providers/okta/okta-connection-enums";
import { TOktaApp, TOktaConnectionConfig } from "../../models/providers/okta/okta-connection-types";

export const oktaConnectionOption = () => {
  return {
    name: "Okta" as const,
    app: AppConnectionProvider.Okta as const,
    methods: Object.values(OktaConnectionMethod) as [OktaConnectionMethod.ApiToken]
  };
};

/** Talks to an Okta org with one connection's API token. */
export class OktaClient {
  constructor(private readonly connection: Pick<TOktaConnectionConfig, "credentials">) {}

  async resolveInstanceUrl() {
    const instanceUrl = removeTrailingSlash(this.connection.credentials.instanceUrl);
    await blockLocalAndPrivateIpAddresses(instanceUrl);
    return instanceUrl;
  }

  async validateCredentials() {
    const { apiToken } = this.connection.credentials;
    const instanceUrl = await this.resolveInstanceUrl();

    try {
      await safeRequest.get(`${instanceUrl}/api/v1/users/me`, {
        headers: {
          Accept: "application/json",
          Authorization: `SSWS ${apiToken}`
        },
        validateStatus: (status) => status === 200
      });
    } catch (error: unknown) {
      throw new AuthenticationRefusedError({
        message: "Unable to validate connection: invalid credentials"
      });
    }

    return this.connection.credentials;
  }

  async listApps() {
    const { apiToken } = this.connection.credentials;
    const instanceUrl = await this.resolveInstanceUrl();

    const { data } = await safeRequest.get<TOktaApp[]>(`${instanceUrl}/api/v1/apps`, {
      headers: {
        Accept: "application/json",
        Authorization: `SSWS ${apiToken}`
      }
    });

    return data.filter((app) => app.status === "ACTIVE" && app.name === "oidc_client");
  }
}
