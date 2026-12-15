import { AxiosError } from "axios";

import { RuleViolationError } from "@app/domains/lib/errors";
import { removeTrailingSlash } from "@app/lib/fn";
import { blockLocalAndPrivateIpAddresses, safeRequest } from "@app/lib/validator";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { WindmillConnectionMethod } from "../../models/providers/windmill/windmill-connection-enums";
import {
  TWindmillConnectionConfig,
  TWindmillWorkspace
} from "../../models/providers/windmill/windmill-connection-types";

export const windmillConnectionOption = () => ({
  name: "Windmill" as const,
  app: AppConnectionProvider.Windmill as const,
  methods: Object.values(WindmillConnectionMethod) as [WindmillConnectionMethod.AccessToken]
});

/** Talks to a Windmill instance with one connection's access token. */
export class WindmillClient {
  constructor(private readonly connection: Pick<TWindmillConnectionConfig, "credentials">) {}

  async resolveInstanceUrl() {
    const instanceUrl = this.connection.credentials.instanceUrl
      ? removeTrailingSlash(this.connection.credentials.instanceUrl)
      : "https://app.windmill.dev";

    await blockLocalAndPrivateIpAddresses(instanceUrl);

    return instanceUrl;
  }

  async validateCredentials() {
    const instanceUrl = await this.resolveInstanceUrl();
    const { accessToken } = this.connection.credentials;

    try {
      await safeRequest.get(`${instanceUrl}/api/workspaces/list`, {
        headers: {
          Authorization: `Bearer ${accessToken}`
        }
      });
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

  async listWorkspaces() {
    const instanceUrl = await this.resolveInstanceUrl();
    const { accessToken } = this.connection.credentials;

    const resp = await safeRequest.get<TWindmillWorkspace[]>(`${instanceUrl}/api/workspaces/list`, {
      headers: {
        Authorization: `Bearer ${accessToken}`
      }
    });

    return resp.data.filter((workspace) => !workspace.deleted);
  }
}
