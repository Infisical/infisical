import { AxiosError } from "axios";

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

const DATADOG_ALLOWED_DOMAIN_SUFFIXES = ["datadoghq.com", "datadoghq.eu", "ddog-gov.com"];

export const getDatadogBaseUrl = async (config: TDatadogConnectionConfig) => {
  const rawUrl = removeTrailingSlash(config.credentials.url);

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
};

export const getDatadogConnectionListItem = () => {
  return {
    name: "Datadog" as const,
    app: AppConnectionProvider.Datadog as const,
    methods: Object.values(DatadogConnectionMethod) as [DatadogConnectionMethod.Token, DatadogConnectionMethod.ApiKey]
  };
};

export const getDatadogAuthHeaders = (connection: DiscriminativePick<TDatadogConnection, "method" | "credentials">) => {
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

type TDatadogJsonApiError = { detail?: string; title?: string; status?: string };

// Datadog v2 errors use JSON:API shape: { errors: [{ detail, title, status }] }.
// Surface the most actionable field; fall back to axios error.message.
export const getDatadogErrorMessage = (error: unknown): string => {
  if (error instanceof AxiosError) {
    const errors = (error.response?.data as { errors?: TDatadogJsonApiError[] } | undefined)?.errors;
    const first = errors?.[0];
    if (first?.detail) return first.detail;
    if (first?.title) return first.title;
    if (error.message) return error.message;
  }
  if (error instanceof Error && error.message) return error.message;
  return "Unknown error";
};

export const validateDatadogConnectionCredentials = async (config: TDatadogConnectionConfig) => {
  const baseUrl = await getDatadogBaseUrl(config);

  try {
    await safeRequest.get(`${baseUrl}/api/v2/validate_keys`, {
      headers: getDatadogAuthHeaders(config)
    });
  } catch (error: unknown) {
    throw new RuleViolationError({
      message: `Failed to validate Datadog credentials: ${getDatadogErrorMessage(error)}`
    });
  }

  return config.credentials;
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

export const listDatadogServiceAccounts = async (connection: TDatadogConnection): Promise<TDatadogServiceAccount[]> => {
  const baseUrl = await getDatadogBaseUrl(connection);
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
        headers: getDatadogAuthHeaders(connection)
      });

      const pageEntries = data.data ?? [];
      rawEntries.push(...pageEntries);

      const totalCount = data.meta?.page?.total_count;
      if (pageEntries.length < PAGE_SIZE) break;
      if (typeof totalCount === "number" && rawEntries.length >= totalCount) break;
    }
  } catch (error: unknown) {
    throw new RuleViolationError({
      message: `Failed to list Datadog service accounts: ${getDatadogErrorMessage(error)}`
    });
  }

  return rawEntries
    .filter((entry) => !entry.attributes?.disabled)
    .map((entry) => ({
      id: entry.id,
      name: entry.attributes?.name || entry.attributes?.email || entry.attributes?.handle || entry.id
    }));
};
