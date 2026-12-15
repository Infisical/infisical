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
 * An uninstall is normally caught earlier, by the refresh in StripeClient.assertAuthorized. One
 * that lands between that refresh and the call arrives here as a 403, so the remedy is offered
 * conditionally rather than asserted.
 *
 * Only an Axios error is actually a response from Stripe. Anything else, eg a local
 * misconfiguration like a missing app key, gets rethrown as itself rather than reworded into
 * a message that blames Stripe or the installed app for something neither caused.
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
