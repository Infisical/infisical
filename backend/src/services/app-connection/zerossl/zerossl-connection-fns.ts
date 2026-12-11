import { createRequestClient } from "@app/lib/config/request";
import { BadRequestError } from "@app/lib/errors";
import { AppConnection } from "@app/services/app-connection/app-connection-enums";
import { IntegrationUrls } from "@app/services/integration-auth/integration-list";

import {
  ZEROSSL_API_MAX_CONTENT_LENGTH,
  ZEROSSL_API_TIMEOUT_MS,
  ZEROSSL_ERROR_CODES
} from "./zerossl-connection-constants";
import { ZeroSslConnectionMethod } from "./zerossl-connection-enums";
import { assertZeroSslSuccessPayload, toZeroSslApiError } from "./zerossl-connection-errors";
import { TZeroSslConnectionConfig } from "./zerossl-connection-types";

export const buildZeroSslAuthHeader = (apiKey: string) => `ApiKey ${apiKey}`;

export const getZeroSslApiBaseUrl = (): string => IntegrationUrls.ZEROSSL_API_URL;

export const getZeroSslConnectionListItem = () => {
  return {
    name: "ZeroSSL" as const,
    app: AppConnection.ZeroSSL as const,
    methods: Object.values(ZeroSslConnectionMethod) as [ZeroSslConnectionMethod.ApiKey]
  };
};

export const validateZeroSslConnectionCredentials = async (config: TZeroSslConnectionConfig) => {
  const { credentials } = config;
  const baseUrl = getZeroSslApiBaseUrl();
  const client = createRequestClient(
    {
      baseURL: baseUrl,
      timeout: ZEROSSL_API_TIMEOUT_MS,
      maxContentLength: ZEROSSL_API_MAX_CONTENT_LENGTH,
      headers: {
        Authorization: buildZeroSslAuthHeader(credentials.apiKey)
      }
    },
    { retries: 0 }
  );

  try {
    const response = await client.get<unknown>("/certificates", {
      params: { limit: 1 }
    });
    assertZeroSslSuccessPayload(response.data, "connection validation", response.status);

    const payload = response.data as { results?: unknown } | undefined;
    if (!payload || !Array.isArray(payload.results)) {
      throw new BadRequestError({
        message: "Unable to validate ZeroSSL connection: unexpected response from ZeroSSL API"
      });
    }
  } catch (error: unknown) {
    if (error instanceof BadRequestError) throw error;

    const apiError = toZeroSslApiError(error, "connection validation");
    if (apiError.code === ZEROSSL_ERROR_CODES.INVALID_ACCESS_KEY || apiError.status === 401) {
      throw new BadRequestError({
        message:
          "ZeroSSL rejected the API access key. Verify the key from your ZeroSSL Developer settings and try again."
      });
    }
    if (apiError.code === ZEROSSL_ERROR_CODES.INACTIVE_USER || apiError.status === 403) {
      throw new BadRequestError({
        message: "ZeroSSL account is inactive or lacks API access. Verify your ZeroSSL account status and try again."
      });
    }
    throw new BadRequestError({ message: apiError.message });
  }

  return credentials;
};
