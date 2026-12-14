import { AxiosError } from "axios";

import { RuleViolationError } from "@app/domains/lib/errors";
import { removeTrailingSlash } from "@app/lib/fn";
import { blockLocalAndPrivateIpAddresses, safeRequest } from "@app/lib/validator";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { OnePassConnectionMethod } from "../../models/providers/1password/1password-connection-enums";
import {
  TOnePassConnection,
  TOnePassConnectionConfig,
  TOnePassVault
} from "../../models/providers/1password/1password-connection-types";

export const getOnePassInstanceUrl = async (config: TOnePassConnectionConfig) => {
  const instanceUrl = removeTrailingSlash(config.credentials.instanceUrl);

  await blockLocalAndPrivateIpAddresses(instanceUrl);

  return instanceUrl;
};

export const getOnePassConnectionListItem = () => {
  return {
    name: "1Password" as const,
    app: AppConnectionProvider.OnePass as const,
    methods: Object.values(OnePassConnectionMethod) as [OnePassConnectionMethod.ApiToken]
  };
};

export const validateOnePassConnectionCredentials = async (config: TOnePassConnectionConfig) => {
  const instanceUrl = await getOnePassInstanceUrl(config);

  const { apiToken } = config.credentials;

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

  return config.credentials;
};

export const listOnePassVaults = async (appConnection: TOnePassConnection) => {
  const instanceUrl = await getOnePassInstanceUrl(appConnection);
  const { apiToken } = appConnection.credentials;

  const resp = await safeRequest.get<TOnePassVault[]>(`${instanceUrl}/v1/vaults`, {
    headers: {
      Authorization: `Bearer ${apiToken}`,
      Accept: "application/json"
    }
  });

  return resp.data;
};
