import { AxiosError } from "axios";

import { RuleViolationError } from "@app/domains/lib/errors";
import { removeTrailingSlash } from "@app/lib/fn";
import { blockLocalAndPrivateIpAddresses, safeRequest } from "@app/lib/validator";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { WindmillConnectionMethod } from "../../models/providers/windmill/windmill-connection-enums";
import {
  TWindmillConnection,
  TWindmillConnectionConfig,
  TWindmillWorkspace
} from "../../models/providers/windmill/windmill-connection-types";

export const getWindmillInstanceUrl = async (config: TWindmillConnectionConfig) => {
  const instanceUrl = config.credentials.instanceUrl
    ? removeTrailingSlash(config.credentials.instanceUrl)
    : "https://app.windmill.dev";

  await blockLocalAndPrivateIpAddresses(instanceUrl);

  return instanceUrl;
};

export const getWindmillConnectionListItem = () => {
  return {
    name: "Windmill" as const,
    app: AppConnectionProvider.Windmill as const,
    methods: Object.values(WindmillConnectionMethod) as [WindmillConnectionMethod.AccessToken]
  };
};

export const validateWindmillConnectionCredentials = async (config: TWindmillConnectionConfig) => {
  const instanceUrl = await getWindmillInstanceUrl(config);
  const { accessToken } = config.credentials;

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

  return config.credentials;
};

export const listWindmillWorkspaces = async (appConnection: TWindmillConnection) => {
  const instanceUrl = await getWindmillInstanceUrl(appConnection);
  const { accessToken } = appConnection.credentials;

  const resp = await safeRequest.get<TWindmillWorkspace[]>(`${instanceUrl}/api/workspaces/list`, {
    headers: {
      Authorization: `Bearer ${accessToken}`
    }
  });

  return resp.data.filter((workspace) => !workspace.deleted);
};
