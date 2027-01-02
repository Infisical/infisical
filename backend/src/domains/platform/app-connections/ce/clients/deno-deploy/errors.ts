import { isAxiosError } from "axios";

import { RuleViolationError } from "@app/domains/lib/errors";

export const toDenoDeployProviderError = (error: unknown, action: string) => {
  if (error instanceof RuleViolationError) return error;

  if (isAxiosError(error)) {
    const status = error.response?.status;
    if (status === 401 || status === 403) {
      return new RuleViolationError({
        message: `Unable to ${action}: the Deno Deploy access token was rejected. Verify the token and try again.`,
        cause: error
      });
    }
    if (status) {
      return new RuleViolationError({
        message: `Unable to ${action}: Deno Deploy returned ${status}. Verify the access token and try again.`,
        cause: error
      });
    }
    return new RuleViolationError({
      message: `Unable to ${action}: could not reach Deno Deploy. Verify the access token and try again.`,
      cause: error
    });
  }

  return new RuleViolationError({
    message: `Unable to ${action}: verify the access token and try again.`,
    cause: error
  });
};
