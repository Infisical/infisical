import { AxiosError } from "axios";

import { RuleViolationError } from "@app/domains/lib/errors";
import { isBadRequestError } from "@app/lib/errors/guards";

export const toChefError = (error: unknown, failedAction: string, fallbackMessage: string) => {
  // gatewayConnectionService.withProxy re-throws callback failures as BadRequestError, so wrap
  // both error types to preserve the Chef operation context in the message
  if (error instanceof AxiosError || isBadRequestError(error)) {
    return new RuleViolationError({
      message: `Failed to ${failedAction}: ${error.message || "Unknown error"}`
    });
  }
  return new RuleViolationError({ message: fallbackMessage });
};
