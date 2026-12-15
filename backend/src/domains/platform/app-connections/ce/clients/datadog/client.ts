import { RuleViolationError } from "@app/domains/lib/errors";
import { removeTrailingSlash } from "@app/lib/fn";
import { DiscriminativePick } from "@app/lib/types";
import { safeRequest } from "@app/lib/validator";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { DatadogConnectionMethod } from "../../models/providers/datadog/datadog-connection-enums";
import {
  TDatadogConnection,
  TDatadogConnectionConfig,
  TDatadogServiceAccount
} from "../../models/providers/datadog/datadog-connection-types";
import { datadogErrorMessage } from "./errors";

const DATADOG_ALLOWED_DOMAIN_SUFFIXES = ["datadoghq.com", "datadoghq.eu", "ddog-gov.com"];

export const datadogConnectionOption = () => {
  return {
    name: "Datadog" as const,
    app: AppConnectionProvider.Datadog as const,
    methods: Object.values(DatadogConnectionMethod) as [DatadogConnectionMethod.Token, DatadogConnectionMethod.ApiKey]
  };
};

export const datadogAuthHeaders = (connection: DiscriminativePick<TDatadogConnection, "method" | "credentials">) => {
  if (connection.method === DatadogConnectionMethod.Token) {
    return {
      Authorization: `Bearer ${connection.credentials.token}`,
      Accept: "application/json"
    };
  }

  return {
    "DD-API-KEY": connection.credentials.apiKey,
    "DD-APPLICATION-KEY": connection.credentials.applicationKey,
    Accept: "application/json"
  };
};

type TDatadogServiceAccountEntry = {
  id: string;
  type: string;
  attributes?: {
    name?: string | null;
    email?: string | null;
    handle?: string | null;
    disabled?: boolean;
  };
};

type TDatadogServiceAccountResponse = {
  data: TDatadogServiceAccountEntry[];
  meta?: {
    page?: {
      total_count?: number;
    };
  };
};

/** Talks to the Datadog API of one connection's site. */
export class DatadogClient {
  constructor(private readonly connection: TDatadogConnectionConfig) {}

  async resolveBaseUrl() {
    const rawUrl = removeTrailingSlash(this.connection.credentials.url);

    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      throw new RuleViolationError({ message: "Invalid Datadog URL" });
    }

    if (parsed.protocol !== "https:") {
      throw new RuleViolationError({ message: "Datadog URL must use HTTPS" });
    }

    const { hostname } = parsed;
    const isAllowedHost = DATADOG_ALLOWED_DOMAIN_SUFFIXES.some(
      (suffix) => hostname === suffix || hostname.endsWith(`.${suffix}`)
    );
    if (!isAllowedHost) {
      throw new RuleViolationError({
        message: "Datadog URL must end with datadoghq.com, datadoghq.eu, or ddog-gov.com"
      });
    }

    return rawUrl;
  }

  async validateCredentials() {
    const baseUrl = await this.resolveBaseUrl();

    try {
      await safeRequest.get(`${baseUrl}/api/v2/validate_keys`, {
        headers: datadogAuthHeaders(this.connection)
      });
    } catch (error: unknown) {
      throw new RuleViolationError({
        message: `Failed to validate Datadog credentials: ${datadogErrorMessage(error)}`
      });
    }

    return this.connection.credentials;
  }

  async listServiceAccounts(): Promise<TDatadogServiceAccount[]> {
    const baseUrl = await this.resolveBaseUrl();
    const PAGE_SIZE = 100;
    const MAX_PAGES = 50;

    const rawEntries: TDatadogServiceAccountEntry[] = [];

    try {
      for (let pageNumber = 0; pageNumber < MAX_PAGES; pageNumber += 1) {
        // eslint-disable-next-line no-await-in-loop
        const { data } = await safeRequest.get<TDatadogServiceAccountResponse>(`${baseUrl}/api/v2/users`, {
          params: {
            "filter[service_account]": "true",
            "page[size]": PAGE_SIZE,
            "page[number]": pageNumber
          },
          headers: datadogAuthHeaders(this.connection)
        });

        const pageEntries = data.data ?? [];
        rawEntries.push(...pageEntries);

        const totalCount = data.meta?.page?.total_count;
        if (pageEntries.length < PAGE_SIZE) break;
        if (typeof totalCount === "number" && rawEntries.length >= totalCount) break;
      }
    } catch (error: unknown) {
      throw new RuleViolationError({
        message: `Failed to list Datadog service accounts: ${datadogErrorMessage(error)}`
      });
    }

    return rawEntries
      .filter((entry) => !entry.attributes?.disabled)
      .map((entry) => ({
        id: entry.id,
        name: entry.attributes?.name || entry.attributes?.email || entry.attributes?.handle || entry.id
      }));
  }
}
