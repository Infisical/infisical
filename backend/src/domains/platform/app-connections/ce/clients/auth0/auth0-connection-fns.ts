import { RuleViolationError } from "@app/domains/lib/errors";
import { TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import { removeTrailingSlash } from "@app/lib/fn";
import { blockLocalAndPrivateIpAddresses, safeRequest } from "@app/lib/validator";

import { encryptAppConnectionCredentials } from "../../models/app-connection-credential-cipher";
import { AppConnectionProvider } from "../../models/app-connection-enums";
import { Auth0ConnectionMethod } from "../../models/providers/auth0/auth0-connection-enums";
import {
  TAuth0AccessTokenResponse,
  TAuth0Connection,
  TAuth0ConnectionConfig
} from "../../models/providers/auth0/auth0-connection-types";
import { TRefreshedCredentialsWriter } from "../../services/dependencies";

export const getAuth0ConnectionListItem = () => {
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

export const getAuth0ConnectionAccessToken = async (
  { id, orgId, credentials, projectId }: TAuth0Connection,
  connectionAccessService: TRefreshedCredentialsWriter,
  kmsDataKeyService: TKmsDataKeyService
) => {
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

  const encryptedCredentials = await encryptAppConnectionCredentials({
    credentials: updatedCredentials,
    orgId,
    kmsDataKeyService,
    projectId
  });

  await connectionAccessService.saveRefreshedCredentials(id, encryptedCredentials);

  return authData.accessToken;
};

export const validateAuth0ConnectionCredentials = async ({ credentials }: TAuth0ConnectionConfig) => {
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
};
