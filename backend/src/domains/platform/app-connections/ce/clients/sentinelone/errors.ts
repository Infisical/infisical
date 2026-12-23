import { isAxiosError } from "axios";

import { isBadRequestError } from "@app/lib/errors/guards";

export const SENTINEL_ONE_REQUEST_TIMEOUT_MS = 15_000;
const SENTINEL_ONE_REQUIRED_ROLE_MESSAGE =
  "The token's service user needs a role that can view endpoints, such as a custom role with Endpoints > View at Account scope";

export const sentinelOneErrorMessage = (error: unknown) => {
  if (isBadRequestError(error)) return error.message;
  if (isAxiosError(error)) {
    if (error.code === "ECONNABORTED" || error.code === "ETIMEDOUT") {
      return `Couldn't reach SentinelOne: no response within ${SENTINEL_ONE_REQUEST_TIMEOUT_MS / 1000} seconds`;
    }
    const status = error.response?.status;
    if (status === 401) return "SentinelOne rejected the API token. It is invalid or expired";
    if (status === 403) return `SentinelOne denied access. ${SENTINEL_ONE_REQUIRED_ROLE_MESSAGE}`;
    if (status === 404) return "SentinelOne returned not found. Check the console URL";
    if (status === 429) return "SentinelOne is rate limiting requests, try again shortly";
    if (status) return `SentinelOne responded with status ${status}`;
    if (error.code) return `Couldn't reach SentinelOne (${error.code})`;
  }
  return "Couldn't reach SentinelOne";
};
