import { AxiosError } from "axios";

import { RuleViolationError } from "@app/domains/lib/errors";

type TStripeOAuthErrorResponse = {
  error?: string;
  // Never surfaced or logged: OAuth error descriptions can echo the code or token they rejected.
  error_description?: string;
};

export const stripeOAuthErrorCode = (error: AxiosError) =>
  (error.response?.data as TStripeOAuthErrorResponse | undefined)?.error;

export const stripeErrorMessage = (error: unknown): string => {
  if (error instanceof AxiosError) {
    const message = (error.response?.data as { error?: { message?: string } } | undefined)?.error?.message;

    return typeof message === "string" ? message : error.message;
  }

  return (error as Error)?.message ?? "Unknown error";
};

export const stripeErrorStatus = (error: unknown): number | undefined =>
  error instanceof AxiosError ? error.response?.status : undefined;

/**
 * An uninstall is usually caught by the refresh in StripeClient.assertAuthorized; one that slips in after it shows
 * up here as a 403, so the message only suggests it. Non-Axios errors (eg a missing app key) are rethrown as is so
 * we don't blame Stripe for them.
 */
export const throwStripeApiKeyManagementError = (accountId: string, error: unknown): never => {
  if (!(error instanceof AxiosError)) throw error;

  throw new RuleViolationError({
    message:
      `Infisical cannot manage API keys on Stripe account '${accountId}'. ` +
      `Stripe returned ${stripeErrorStatus(error) ?? "no status"}: ${stripeErrorMessage(error)}. ` +
      `If the Infisical app was removed from this Stripe account, reinstall it and reconnect.`
  });
};
