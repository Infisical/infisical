import { AxiosError } from "axios";

import { RuleViolationError } from "@app/domains/lib/errors";
import { isBadRequestError } from "@app/lib/errors/guards";

// Chef Infra Server puts the reason for a refusal in the body as { "error": [...] }, sometimes as a single string.
const chefErrorReason = (error: AxiosError) => {
  const reason = (error.response?.data as { error?: unknown } | undefined)?.error;
  if (typeof reason === "string") return reason;
  if (Array.isArray(reason)) return reason.filter((part): part is string => typeof part === "string").join("; ");
  return undefined;
};

export const toChefError = (error: unknown, failedAction: string, fallbackMessage: string) => {
  // gatewayConnectionService.withProxy re-throws callback failures as BadRequestError, so wrap
  // both error types to preserve the Chef operation context in the message
  if (error instanceof AxiosError || isBadRequestError(error)) {
    // withProxy keeps the failed request on the `error` property of the BadRequestError it throws
    const cause = isBadRequestError(error) && "error" in error ? error.error : error;
    const reason = cause instanceof AxiosError ? chefErrorReason(cause) : undefined;
    return new RuleViolationError({
      message: `Failed to ${failedAction}: ${reason || error.message || "Unknown error"}`
    });
  }
  return new RuleViolationError({ message: fallbackMessage });
};
