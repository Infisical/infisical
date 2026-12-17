import { isAxiosError } from "axios";

export const coolifyErrorMessage = (error: unknown, fallback: string) => {
  if (isAxiosError<{ message?: unknown }>(error)) {
    const status = error.response?.status;

    if (status === 401)
      return "Coolify rejected the API token. Check that it hasn't expired, been paused or been revoked";
    if (status && status >= 300 && status < 400) {
      return "Coolify redirected the request. Use the exact instance URL, with https";
    }

    // Coolify explains most refusals in the body, such as a missing token permission or the API being disabled
    const message = error.response?.data?.message;
    if (typeof message === "string" && message) return message;

    return error.message || fallback;
  }

  return error instanceof Error ? error.message : fallback;
};
