import { AxiosError } from "axios";
import { UnrecoverableError } from "bullmq";

import { ExternalSystemError } from "@app/domains/lib/errors";
import { isBadRequestError } from "@app/lib/errors/guards";
import { logger, sanitizeUrlForLog } from "@app/lib/logger";

import { SERVICENOW_ERROR_DETAIL_MAX_CHARS } from "./constants";
import { ServiceNowRequestOperation } from "./enums";
import { ServiceNowErrorResponseSchema } from "./schemas";
import { TServiceNowRequestFailureContext } from "./types";

const describeInstance = (instanceUrl: string) => {
  try {
    return new URL(instanceUrl).host;
  } catch {
    return "the configured instance";
  }
};

// Scripted REST responses may arrive bare or wrapped in the platform's `result` envelope.
export const unwrapServiceNowResult = (data: unknown) =>
  data && typeof data === "object" && "result" in data ? (data as { result: unknown }).result : data;

const extractErrorDetail = (data: unknown) => {
  const parsed = ServiceNowErrorResponseSchema.safeParse(unwrapServiceNowResult(data));
  if (!parsed.success) return null;

  const { error } = parsed.data;
  if (error === undefined || error === null) return null;

  const detail = typeof error === "string" ? error : JSON.stringify(error);
  return detail.slice(0, SERVICENOW_ERROR_DETAIL_MAX_CHARS);
};

// Retryable failures are ExternalSystemError; anything a retry cannot fix is UnrecoverableError.
export const toServiceNowRequestError = (
  err: unknown,
  instanceUrl: string,
  operation: ServiceNowRequestOperation = ServiceNowRequestOperation.Dispatch
) => {
  const instance = describeInstance(instanceUrl);
  const unreachable = (code?: string) =>
    new ExternalSystemError({
      message: `ServiceNow instance ${instance} could not be reached${code ? ` (${code})` : ""}. Check the instance URL and that the instance is reachable from Infisical.`
    });

  if (!(err instanceof AxiosError)) return unreachable();

  const status = err.response?.status;
  if (!status) return unreachable(err.code);

  // ServiceNow answers an unauthenticated request with a redirect to its login page, and safeRequest
  // does not follow redirects, so a rejected credential arrives as a 3xx rather than a 401.
  if ((status >= 300 && status < 400) || status === 401 || status === 403) {
    return new UnrecoverableError(
      `ServiceNow instance ${instance} rejected the integration user's credentials (HTTP ${status}). Verify the username and password of the ServiceNow Connection and that the account is active.`
    );
  }

  if (status === 404) {
    return new UnrecoverableError(
      operation === ServiceNowRequestOperation.Read
        ? `ServiceNow instance ${instance} no longer has the record for this request (HTTP 404). Create the request again.`
        : `ServiceNow instance ${instance} has no Infisical Approvals application endpoint (HTTP 404). Install and activate the Infisical Approvals application on the instance.`
    );
  }

  if (status === 400 || status === 422) {
    const detail = extractErrorDetail(err.response?.data);
    return new UnrecoverableError(
      `ServiceNow instance ${instance} rejected the request (HTTP ${status})${detail ? `: ${detail}` : ""}.`
    );
  }

  if (status === 429) {
    logger.warn(
      { status, instance },
      `ServiceNow instance ${instance} is rate limiting requests from Infisical (HTTP 429).`
    );
    return new ExternalSystemError({
      message: `ServiceNow instance ${instance} could not accept the request.`
    });
  }

  return new ExternalSystemError({
    message: `ServiceNow instance ${instance} returned a server error (HTTP ${status}).`
  });
};

// safeRequest's own refusals (private IP, unresolvable host, credentials in the URL) already name
// what is wrong and pass through. Everything else is logged without the raw error, which carries the
// password at config.auth.password and, on dispatch, the callback token in config.data.
export const toLoggedServiceNowRequestError = (
  error: unknown,
  {
    instanceUrl,
    connectionId,
    operation,
    action,
    delegatedRequestId,
    approvalRequestId
  }: TServiceNowRequestFailureContext
) => {
  if (isBadRequestError(error)) return error;

  const responseStatus = error instanceof AxiosError ? error.response?.status : undefined;
  const code = error instanceof AxiosError ? error.code : undefined;

  logger.warn(
    {
      status: responseStatus,
      code,
      message: (error as Error)?.message,
      instanceUrl: sanitizeUrlForLog(instanceUrl)
    },
    `${action} [delegatedRequestId=${delegatedRequestId}] [approvalRequestId=${approvalRequestId}] [connectionId=${connectionId}] [status=${responseStatus ?? "none"}]`
  );

  return toServiceNowRequestError(error, instanceUrl, operation);
};
