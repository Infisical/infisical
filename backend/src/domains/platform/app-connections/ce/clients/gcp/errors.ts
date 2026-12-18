import { AxiosError } from "axios";

import { RuleViolationError } from "@app/domains/lib/errors";
import { GatewayTimeoutError } from "@app/lib/errors";

export type TGoogleApiError = {
  error?: {
    status?: string;
    message?: string;
    errors?: { reason?: string }[];
    details?: { "@type"?: string; reason?: string }[];
  };
};

export type TGcpStsErrorResponse = { error?: string; error_description?: string };

const GOOGLE_API_MESSAGE_MAX_LENGTH = 500;

const isBulleted = (line: string) => line.startsWith("* ") || line.startsWith("- ");

// Google splits a message over bulleted lines, sometimes with the two characters backslash and n rather than a line
// break. Every surface shows an error as plain text, so the lines are folded into one with Google's words unchanged.
export const describeGoogleApiMessage = (message: string) => {
  const folded = message
    .split("\\n")
    .flatMap((part) => part.split("\n"))
    .map((line) => {
      const start = line.trimStart();
      const text = (isBulleted(start) ? start.slice(2) : start).trim();
      return text.endsWith(".") ? text.slice(0, -1) : text;
    })
    .filter(Boolean)
    .reduce((joined, line) => (joined ? `${joined}${joined.endsWith(":") ? " " : "; "}${line}` : line), "");

  return folded.length > GOOGLE_API_MESSAGE_MAX_LENGTH
    ? `${folded.slice(0, GOOGLE_API_MESSAGE_MAX_LENGTH)}...`
    : folded;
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

export const withoutTrailingPeriod = (text: string) => (text.endsWith(".") ? text.slice(0, -1) : text);

// Only a 4xx is GCP refusing the request. A timeout, network error or 5xx is GCP failing
export const isGcpRefusal = (error: unknown) => {
  const status = error instanceof AxiosError ? error.response?.status : undefined;
  return status !== undefined && status >= 400 && status < 500;
};

export const toGcpUpstreamError = (error: unknown, service: string, detail: string, timeoutMs: number) => {
  if (error instanceof AxiosError && (error.code === AxiosError.ECONNABORTED || error.code === AxiosError.ETIMEDOUT)) {
    return new GatewayTimeoutError({
      message: `${service} did not respond within ${timeoutMs / 1000} seconds. Try again later.`
    });
  }

  const status = error instanceof AxiosError ? error.response?.status : undefined;
  return new RuleViolationError({
    message: `${service} could not complete the request${status ? ` (HTTP ${status})` : ""}: ${withoutTrailingPeriod(detail)}. Try again later.`
  });
};
