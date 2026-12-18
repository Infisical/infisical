import { AxiosError } from "axios";

import { RuleViolationError } from "@app/domains/lib/errors";
import { isBadRequestError } from "@app/lib/errors/guards";

export const toExternalInfisicalError = (
  error: unknown,
  {
    axiosPrefix,
    fallbackMessage,
    includeCause
  }: { axiosPrefix: string; fallbackMessage: string; includeCause: boolean }
): Error => {
  if (isBadRequestError(error)) return error;

  if (error instanceof AxiosError) {
    return new RuleViolationError({ message: `${axiosPrefix}: ${error.message || "Unknown error"}` });
  }

  return new RuleViolationError({
    message: fallbackMessage,
    ...(includeCause && { cause: error as Error })
  });
};
