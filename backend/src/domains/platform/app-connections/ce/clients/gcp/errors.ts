import { AxiosError } from "axios";

import { RuleViolationError } from "@app/domains/lib/errors";

export type TGoogleApiError = {
  error?: {
    status?: string;
    message?: string;
    errors?: { reason?: string }[];
    details?: { "@type"?: string; reason?: string }[];
  };
};

export const isGcpServiceDisabledError = (body: TGoogleApiError | undefined, message: string) =>
  Boolean(body?.error?.details?.some((detail) => detail.reason === "SERVICE_DISABLED")) ||
  Boolean(body?.error?.errors?.some((err) => err.reason === "accessNotConfigured")) ||
  message.includes("has not been used in project");

export const toGcpDiscoveryError = (error: unknown, context: { api: string; gcpProjectId?: string }) => {
  if (!(error instanceof AxiosError)) return error;

  const body = error.response?.data as TGoogleApiError | undefined;
  const message = body?.error?.message ?? error.message;
  const scope = context.gcpProjectId ? `GCP project "${context.gcpProjectId}"` : "your GCP project";

  if (error.response?.status === 403) {
    if (isGcpServiceDisabledError(body, message)) {
      return new RuleViolationError({
        message: `The ${context.api} API is not enabled on ${scope}. Enable it in the Google Cloud console and try again.`
      });
    }

    return new RuleViolationError({
      message: `The connection's service account does not have access to ${scope} via the ${context.api} API. Grant it the required roles on that project and try again.`
    });
  }

  if (error.response?.status === 404) {
    return new RuleViolationError({ message: `${scope} was not found. Verify the project ID.` });
  }

  return new RuleViolationError({ message: `${context.api} request failed: ${message}` });
};
