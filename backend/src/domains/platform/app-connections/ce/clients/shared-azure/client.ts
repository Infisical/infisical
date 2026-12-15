import { AxiosError } from "axios";

import { RuleViolationError } from "@app/domains/lib/errors";
import { getConfig } from "@app/lib/config/env";
import { request } from "@app/lib/config/request";
import { IntegrationUrls } from "@app/services/integration-auth/integration-list";
import { getAppConnectionOidcSubject, getOidcIssuerUrl } from "@app/services/oidc-issuer/oidc-issuer-fns";
import { TOidcIssuerServiceFactory } from "@app/services/oidc-issuer/oidc-issuer-service";
import { TSignOidcIssuerTokenDTO } from "@app/services/oidc-issuer/oidc-issuer-types";

import { TRefreshedCredentialsWriter } from "../../services/dependencies";
import { generateClientAssertion } from "./client-assertion";

// Entra only accepts federated tokens with this audience
const AZURE_FEDERATED_TOKEN_AUDIENCE = "api://AzureADTokenExchange";

// Refreshed early so a request never starts with a token about to lapse
const AZURE_ACCESS_TOKEN_REFRESH_BUFFER_MS = 5 * 60 * 1000;

export const isAzureAccessTokenValid = <T extends { accessToken?: string; expiresAt?: number }>(
  credentials: T
): credentials is T & { accessToken: string; expiresAt: number } =>
  Boolean(
    credentials.accessToken &&
    credentials.expiresAt &&
    credentials.expiresAt > Date.now() + AZURE_ACCESS_TOKEN_REFRESH_BUFFER_MS
  );

type TAzureTokenResponse = { access_token: string; expires_in: number };

export const azureTokenErrorMessage = (error: AxiosError) =>
  `Failed to get access token: ${
    (error.response?.data as { error_description?: string } | undefined)?.error_description || "Unknown error"
  }`;

/** Returns the stored token while it is valid, else requests a new one and saves it with the credentials. */
export const cachedAzureAccessToken = async <T extends { accessToken?: string; expiresAt?: number }>(
  { connectionId, credentials }: { connectionId: string; credentials: T },
  requestToken: () => Promise<{ data: TAzureTokenResponse }>,
  connectionAccessService: TRefreshedCredentialsWriter
) => {
  if (isAzureAccessTokenValid(credentials)) return credentials.accessToken;

  const requestedAt = Date.now();
  const { data } = await requestToken();

  await connectionAccessService.saveRefreshedCredentials(connectionId, {
    ...credentials,
    accessToken: data.access_token,
    expiresAt: requestedAt + data.expires_in * 1000
  });

  return data.access_token;
};

// Not stored with the credentials, so the issuer follows SITE_URL if it changes. Without SITE_URL there is no issuer,
// but reading the connection must still work.
export const azureConnectionFederatedCredential = ({ id, orgId }: { id: string; orgId: string }) => {
  const { SITE_URL } = getConfig();

  return {
    issuerUrl: SITE_URL ? getOidcIssuerUrl(SITE_URL, orgId) : null,
    subjectIdentifier: getAppConnectionOidcSubject(id),
    audience: AZURE_FEDERATED_TOKEN_AUDIENCE
  };
};

/**
 * Exchanges credentials for a Microsoft Entra access token on one tenant. Each method sends the request as it is,
 * so callers keep their own error handling. The endpoints differ when the tenant is empty: the form-encoded
 * methods fall back to `common`, `withManagedIdentity` puts the empty tenant in the URL, and
 * `withClientSecretForm` posts to `https://login.microsoftonline.com/<tenant>/oauth2/v2.0/token` as written.
 */
export class AzureTokenClient {
  constructor(private readonly tenantId: string | undefined) {}

  private get tokenUrl() {
    return IntegrationUrls.AZURE_TOKEN_URL.replace("common", this.tenantId || "common");
  }

  async exchangeAuthorizationCode<T>({
    code,
    scope,
    clientId,
    clientSecret,
    redirectUri
  }: {
    code: string;
    scope: string;
    clientId: string;
    clientSecret: string;
    redirectUri: string;
  }) {
    return request.post<T>(
      this.tokenUrl,
      new URLSearchParams({
        grant_type: "authorization_code",
        code,
        scope,
        client_id: clientId,
        client_secret: clientSecret,
        redirect_uri: redirectUri
      })
    );
  }

  async refresh<T>({
    refreshToken,
    scope,
    clientId,
    clientSecret
  }: {
    refreshToken: string;
    scope: string;
    clientId: string;
    clientSecret: string;
  }) {
    return request.post<T>(
      this.tokenUrl,
      new URLSearchParams({
        grant_type: "refresh_token",
        scope,
        client_id: clientId,
        client_secret: clientSecret,
        refresh_token: refreshToken
      })
    );
  }

  async withClientSecret<T>({
    scope,
    clientId,
    clientSecret
  }: {
    scope: string;
    clientId: string;
    clientSecret: string;
  }) {
    return request.post<T>(
      this.tokenUrl,
      new URLSearchParams({
        grant_type: "client_credentials",
        scope,
        client_id: clientId,
        client_secret: clientSecret
      })
    );
  }

  async withCertificate<T>({
    scope,
    clientId,
    privateKey,
    certificateBody
  }: {
    scope: string;
    clientId: string;
    privateKey: string;
    certificateBody: string;
  }) {
    const clientAssertion = generateClientAssertion(clientId, this.tenantId as string, privateKey, certificateBody);

    return request.post<T>(
      this.tokenUrl,
      new URLSearchParams({
        grant_type: "client_credentials",
        scope,
        client_id: clientId,
        client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
        client_assertion: clientAssertion
      })
    );
  }

  async withClientSecretForm<T>({
    scope,
    clientId,
    clientSecret
  }: {
    scope: string;
    clientId: string;
    clientSecret: string;
  }) {
    return request.post<T>(
      `https://login.microsoftonline.com/${this.tenantId}/oauth2/v2.0/token`,
      new URLSearchParams({
        grant_type: "client_credentials",
        client_id: clientId,
        client_secret: clientSecret,
        scope
      }).toString(),
      {
        headers: {
          "Content-Type": "application/x-www-form-urlencoded"
        }
      }
    );
  }

  async withManagedIdentity(
    {
      appConnection,
      clientId,
      scope
    }: { appConnection: TSignOidcIssuerTokenDTO["appConnection"]; clientId: string; scope: string },
    oidcIssuerService: Pick<TOidcIssuerServiceFactory, "signToken">
  ) {
    const clientAssertion = await oidcIssuerService.signToken({
      appConnection,
      audience: AZURE_FEDERATED_TOKEN_AUDIENCE
    });

    const { data } = await request.post<{ access_token: string; expires_in: number }>(
      IntegrationUrls.AZURE_TOKEN_URL.replace("common", this.tenantId as string),
      new URLSearchParams({
        grant_type: "client_credentials",
        scope,
        client_id: clientId,
        client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
        client_assertion: clientAssertion
      })
    );

    return { accessToken: data.access_token, expiresAt: Date.now() + data.expires_in * 1000 };
  }
}

/** Exchanges an OAuth authorization code during validation, with the error messages the connection form shows. */
export const exchangeAzureAuthorizationCode = async <T>(
  tenantId: string | undefined,
  params: Parameters<AzureTokenClient["exchangeAuthorizationCode"]>[0]
) => {
  try {
    const { data } = await new AzureTokenClient(tenantId).exchangeAuthorizationCode<T>(params);
    return data;
  } catch (error) {
    if (error instanceof AxiosError) throw new RuleViolationError({ message: azureTokenErrorMessage(error) });
    throw new RuleViolationError({ message: "Unable to validate connection: verify credentials" });
  }
};

export const cachedManagedIdentityAccessToken = async (
  {
    appConnection,
    scope
  }: {
    appConnection: TSignOidcIssuerTokenDTO["appConnection"] & { credentials: unknown };
    scope: string;
  },
  {
    connectionAccessService,
    oidcIssuerService
  }: {
    connectionAccessService: TRefreshedCredentialsWriter;
    oidcIssuerService: Pick<TOidcIssuerServiceFactory, "signToken">;
  }
) => {
  const credentials = appConnection.credentials as {
    tenantId: string;
    clientId: string;
    accessToken?: string;
    expiresAt?: number;
  };

  if (isAzureAccessTokenValid(credentials)) return credentials.accessToken;

  const managedIdentityToken = await new AzureTokenClient(credentials.tenantId).withManagedIdentity(
    { appConnection, clientId: credentials.clientId, scope },
    oidcIssuerService
  );

  await connectionAccessService.saveRefreshedCredentials(appConnection.id, { ...credentials, ...managedIdentityToken });

  return managedIdentityToken.accessToken;
};
