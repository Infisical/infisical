import { RuleViolationError } from "@app/domains/lib/errors";
import { createRequestClient } from "@app/lib/config/request";
import { isBadRequestError } from "@app/lib/errors/guards";
import { IntegrationUrls } from "@app/services/integration-auth/integration-list";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import {
  ZEROSSL_API_MAX_CONTENT_LENGTH,
  ZEROSSL_API_TIMEOUT_MS,
  ZEROSSL_ERROR_CODES
} from "../../models/providers/zerossl/zerossl-connection-constants";
import { ZeroSslConnectionMethod } from "../../models/providers/zerossl/zerossl-connection-enums";
import { TZeroSslConnectionConfig } from "../../models/providers/zerossl/zerossl-connection-types";
import { assertZeroSslSuccessPayload, toZeroSslApiError } from "./errors";

export const buildZeroSslAuthHeader = (apiKey: string) => `ApiKey ${apiKey}`;

export const zeroSslApiBaseUrl = (): string => IntegrationUrls.ZEROSSL_API_URL;

export const zeroSslConnectionOption = () => {
  return {
    name: "ZeroSSL" as const,
    app: AppConnectionProvider.ZeroSSL as const,
    methods: Object.values(ZeroSslConnectionMethod) as [ZeroSslConnectionMethod.ApiKey]
  };
};

/** Talks to the ZeroSSL API with one connection's API access key. */
export class ZeroSslClient {
  constructor(private readonly connection: Pick<TZeroSslConnectionConfig, "credentials">) {}

  async validateCredentials() {
    const { credentials } = this.connection;
    const baseUrl = zeroSslApiBaseUrl();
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
        throw new RuleViolationError({
          message: "Unable to validate ZeroSSL connection: unexpected response from ZeroSSL API"
        });
      }
    } catch (error: unknown) {
      if (isBadRequestError(error)) throw error;

      const apiError = toZeroSslApiError(error, "connection validation");
      if (apiError.code === ZEROSSL_ERROR_CODES.INVALID_ACCESS_KEY || apiError.status === 401) {
        throw new RuleViolationError({
          message:
            "ZeroSSL rejected the API access key. Verify the key from your ZeroSSL Developer settings and try again."
        });
      }
      if (apiError.code === ZEROSSL_ERROR_CODES.INACTIVE_USER || apiError.status === 403) {
        throw new RuleViolationError({
          message: "ZeroSSL account is inactive or lacks API access. Verify your ZeroSSL account status and try again."
        });
      }
      throw new RuleViolationError({ message: apiError.message });
    }

    return credentials;
  }
}
