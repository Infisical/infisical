import { RuleViolationError } from "@app/domains/lib/errors";
import { isBadRequestError } from "@app/lib/errors/guards";
import { removeTrailingSlash } from "@app/lib/fn";
import { blockLocalAndPrivateIpAddresses, safeRequest } from "@app/lib/validator";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { SalesforceConnectionMethod } from "../../models/providers/salesforce/salesforce-connection-enums";
import {
  TSalesforceConnectionConfig,
  TSalesforceOauthApp,
  TSalesforceOauthUsageResponse,
  TSalesforceTokenResponse
} from "../../models/providers/salesforce/salesforce-connection-types";

export const SALESFORCE_API_VERSION = "v65.0";

const normalizeInstanceUrl = (instanceUrl: string) =>
  removeTrailingSlash(instanceUrl.startsWith("http") ? instanceUrl : `https://${instanceUrl}`);

// Salesforce returns its links as paths on the instance the connection authenticated with
export const resolveSalesforcePath = (instanceUrl: string, path: string) => {
  if (!path.startsWith("/")) {
    throw new RuleViolationError({
      message:
        "Salesforce returned a link outside the connection's instance URL. Check that the instance URL points to your Salesforce org."
    });
  }
  return `${instanceUrl}${path}`;
};

export const salesforceConnectionOption = () => {
  return {
    name: "Salesforce" as const,
    app: AppConnectionProvider.Salesforce as const,
    methods: Object.values(SalesforceConnectionMethod) as [SalesforceConnectionMethod.ClientCredentials]
  };
};

// Cap pagination so a misbehaving Salesforce response cannot make this loop unbounded.
const SALESFORCE_OAUTH_APPS_PAGE_LIMIT = 10;

/** Talks to a Salesforce org with one connection's client credentials. */
export class SalesforceClient {
  constructor(private readonly connection: Pick<TSalesforceConnectionConfig, "credentials">) {}

  async getAccessToken(): Promise<{ accessToken: string; instanceUrl: string }> {
    const { instanceUrl, consumerKey, consumerSecret } = this.connection.credentials;
    const normalizedInstanceUrl = normalizeInstanceUrl(instanceUrl);
    await blockLocalAndPrivateIpAddresses(normalizedInstanceUrl);

    const { data } = await safeRequest.request<TSalesforceTokenResponse>({
      method: "POST",
      url: `${normalizedInstanceUrl}/services/oauth2/token`,
      headers: { "content-type": "application/x-www-form-urlencoded" },
      data: new URLSearchParams({
        grant_type: "client_credentials",
        client_id: consumerKey,
        client_secret: consumerSecret
      })
    });

    if (data.token_type !== "Bearer") {
      throw new RuleViolationError({
        message: `Unable to authenticate Salesforce connection: unexpected token type "${data.token_type}".`
      });
    }

    return { accessToken: data.access_token, instanceUrl: normalizedInstanceUrl };
  }

  async listOauthApps(): Promise<TSalesforceOauthApp[]> {
    const { accessToken, instanceUrl } = await this.getAccessToken();
    const headers = { Authorization: `Bearer ${accessToken}`, Accept: "application/json" };

    const apps: TSalesforceOauthApp[] = [];
    let nextUrl: string | null = `/services/data/${SALESFORCE_API_VERSION}/apps/oauth/usage`;

    for (let page = 0; page < SALESFORCE_OAUTH_APPS_PAGE_LIMIT && nextUrl; page += 1) {
      const url = resolveSalesforcePath(instanceUrl, nextUrl);
      // eslint-disable-next-line no-await-in-loop
      const response = await safeRequest.request<TSalesforceOauthUsageResponse>({
        method: "GET",
        url,
        headers
      });

      apps.push(...(response.data.apps ?? []));
      nextUrl = response.data.nextPageUrl ?? null;
    }

    return apps;
  }

  async validateCredentials() {
    const { credentials } = this.connection;
    try {
      await this.getAccessToken();
    } catch (error: unknown) {
      if (isBadRequestError(error)) throw error;
      throw new RuleViolationError({
        message: `Failed to validate credentials: ${(error as Error).message ?? "verify credentials"}`
      });
    }

    return credentials;
  }
}
