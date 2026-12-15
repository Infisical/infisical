import { AxiosError } from "axios";

import { RuleViolationError } from "@app/domains/lib/errors";
import { removeTrailingSlash } from "@app/lib/fn";
import { blockLocalAndPrivateIpAddresses, safeRequest } from "@app/lib/validator";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { OnePassConnectionMethod } from "../../models/providers/1password/1password-connection-enums";
import { TOnePassConnectionConfig, TOnePassVault } from "../../models/providers/1password/1password-connection-types";

export const onePassConnectionOption = () => {
  return {
    name: "1Password" as const,
    app: AppConnectionProvider.OnePass as const,
    methods: Object.values(OnePassConnectionMethod) as [OnePassConnectionMethod.ApiToken]
  };
};

/** Talks to a 1Password Connect server with one connection's API token. */
export class OnePassClient {
  constructor(private readonly connection: Pick<TOnePassConnectionConfig, "credentials">) {}

  async resolveInstanceUrl() {
    const instanceUrl = removeTrailingSlash(this.connection.credentials.instanceUrl);

    await blockLocalAndPrivateIpAddresses(instanceUrl);

    return instanceUrl;
  }

  async validateCredentials() {
    const instanceUrl = await this.resolveInstanceUrl();

    const { apiToken } = this.connection.credentials;

    try {
      const res = await safeRequest.get(`${instanceUrl}/v1/vaults`, {
        headers: {
          Authorization: `Bearer ${apiToken}`,
          Accept: "application/json"
        }
      });

      if (!Array.isArray(res.data)) {
        throw new AxiosError("Invalid response from 1Password API");
      }
    } catch (error: unknown) {
      if (error instanceof AxiosError) {
        throw new RuleViolationError({
          message: `Failed to validate credentials: ${error.message || "Unknown error"}`
        });
      }
      throw new RuleViolationError({
        message: "Unable to validate connection: verify credentials"
      });
    }

    return this.connection.credentials;
  }

  async listVaults() {
    const instanceUrl = await this.resolveInstanceUrl();
    const { apiToken } = this.connection.credentials;

    const resp = await safeRequest.get<TOnePassVault[]>(`${instanceUrl}/v1/vaults`, {
      headers: {
        Authorization: `Bearer ${apiToken}`,
        Accept: "application/json"
      }
    });

    return resp.data;
  }
}
