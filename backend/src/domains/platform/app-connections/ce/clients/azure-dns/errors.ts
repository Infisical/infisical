import { AxiosError } from "axios";

import { RuleViolationError } from "@app/domains/lib/errors";
import { isBadRequestError } from "@app/lib/errors/guards";
import { logger } from "@app/lib/logger";

export const throwAzureDnsSubscriptionAccessError = (error: unknown): never => {
  if (error instanceof AxiosError) {
    const data = error.response?.data as { error?: { message?: string }; error_description?: string } | undefined;
    throw new RuleViolationError({
      message: `Failed to validate credentials: ${
        data?.error?.message || data?.error_description || error.message || "Unknown error"
      }`
    });
  }
  if (isBadRequestError(error)) {
    throw error;
  }
  logger.error(error, "Error validating Azure DNS connection credentials");
  throw new RuleViolationError({
    message: "Unable to validate connection: verify credentials"
  });
};
