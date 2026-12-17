import { isAxiosError } from "axios";

import { EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";
import { isBadRequestError, isNotFoundError } from "@app/lib/errors/guards";
import { logger, sanitizeUrlForLog } from "@app/lib/logger";

export const JIRA_REQUEST_TIMEOUT_MS = 15_000;
const JIRA_MAX_ERROR_DETAIL_LENGTH = 300;

export const isJiraNotFoundError = (error: unknown) => isAxiosError(error) && error.response?.status === 404;

export const jiraErrorMessage = (error: unknown) => {
  if (isBadRequestError(error) || isNotFoundError(error) || error instanceof EntityNotFoundError) return error.message;

  if (isAxiosError(error)) {
    if (error.code === "ECONNABORTED" || error.code === "ETIMEDOUT") {
      return `Jira did not respond within ${JIRA_REQUEST_TIMEOUT_MS / 1000} seconds`;
    }

    const status = error.response?.status;
    if (status === 401) return "Jira rejected the connection's credentials";
    if (status === 403) return "The connection's Jira account doesn't have permission for this";
    if (status && status >= 300 && status < 400) {
      return "Jira redirected the request, so the instance URL is likely wrong. Use your Jira site's base URL";
    }

    const body = error.response?.data as { errorMessages?: unknown[]; errors?: Record<string, unknown> } | undefined;
    const detail = [...(body?.errorMessages ?? []), ...Object.values(body?.errors ?? {})].find(
      (message): message is string => typeof message === "string" && Boolean(message.trim())
    );
    if (detail) return detail.slice(0, JIRA_MAX_ERROR_DETAIL_LENGTH);

    if (status) return `Jira responded with status ${status}`;
    if (error.code) return `Couldn't reach Jira (${error.code})`;
  }

  return "Couldn't reach Jira";
};

export const logJiraError = (error: unknown, action: string) => {
  logger.error(
    {
      status: isAxiosError(error) ? error.response?.status : undefined,
      code: isAxiosError(error) ? error.code : undefined,
      url: isAxiosError(error) && error.config?.url ? sanitizeUrlForLog(error.config.url) : undefined,
      message: error instanceof Error ? error.message : String(error)
    },
    `Jira request failed [action=${action}]`
  );
};

export const toJiraToolError = (error: unknown, key?: string) => {
  if (key && isJiraNotFoundError(error)) {
    return new RuleViolationError({ message: `${key} doesn't exist, or the Jira connection can't see it` });
  }
  return new RuleViolationError({ message: jiraErrorMessage(error) });
};
