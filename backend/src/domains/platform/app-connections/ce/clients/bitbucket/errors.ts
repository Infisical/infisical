import { AxiosError, HttpStatusCode } from "axios";

import { RuleViolationError } from "@app/domains/lib/errors";

export const ensureBitbucketRateLimitNotExceeded = (error: unknown): never => {
  if (error instanceof AxiosError && error.response?.status === HttpStatusCode.TooManyRequests) {
    throw new RuleViolationError({
      message:
        "Request to Bitbucket was blocked due to rate limiting. Bitbucket's rate limit window is 1 hour. Please try again later."
    });
  }
  throw error;
};
