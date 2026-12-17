import { isAxiosError } from "axios";

export const buildkiteErrorMessage = (error: unknown) => {
  if (isAxiosError<{ message?: unknown }>(error)) {
    const status = error.response?.status;

    if (status === 401) return "Buildkite rejected the API access token. Check that it hasn't expired or been revoked";
    if (status === 429) return "Buildkite's API rate limit was reached. Try again in a minute";

    const message = error.response?.data?.message;
    if (typeof message === "string" && message) return message;

    return error.message;
  }

  return error instanceof Error ? error.message : "Unknown error";
};
