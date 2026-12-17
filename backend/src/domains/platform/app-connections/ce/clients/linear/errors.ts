import { isAxiosError } from "axios";

import { RuleViolationError } from "@app/domains/lib/errors";
import { isResponseTooLargeError } from "@app/lib/config/request";
import { isBadRequestError } from "@app/lib/errors/guards";

export const LINEAR_REQUEST_TIMEOUT_MS = 15_000;
const LINEAR_MAX_ERROR_DETAIL_LENGTH = 300;

export type TLinearGraphqlError = {
  message?: string;
  extensions?: { code?: string; userPresentableMessage?: string };
};

export class LinearGraphqlError extends Error {
  code: string | null;

  constructor(error: TLinearGraphqlError) {
    super(error.extensions?.userPresentableMessage || error.message || "Linear returned an error");
    this.name = "LinearGraphqlError";
    this.code = error.extensions?.code ?? null;
  }
}

export const readLinearGraphqlErrors = (data: unknown) => {
  const errors = (data as { errors?: unknown } | undefined)?.errors;
  return Array.isArray(errors) ? (errors as TLinearGraphqlError[]) : [];
};

// Linear reports a missing issue as a generic INPUT_ERROR, so only the message identifies it
const LINEAR_NOT_FOUND_MESSAGES = ["could not find referenced", "entity not found"];

export const isLinearNotFoundError = (error: unknown) =>
  error instanceof LinearGraphqlError &&
  LINEAR_NOT_FOUND_MESSAGES.some((message) => error.message.toLowerCase().includes(message));

export const linearErrorMessage = (error: unknown) => {
  if (isBadRequestError(error)) return error.message;

  if (error instanceof LinearGraphqlError) {
    if (error.code === "AUTHENTICATION_ERROR") return "Linear rejected the connection's API key";
    if (error.code === "FORBIDDEN") return "The connection's Linear API key doesn't have permission for this";
    if (error.code === "RATELIMITED") return "Linear is rate limiting the connection's API key";
    if (isLinearNotFoundError(error)) return error.message.slice(0, LINEAR_MAX_ERROR_DETAIL_LENGTH);
    return error.code ? `Linear returned an error (${error.code})` : "Linear returned an error";
  }

  if (isAxiosError(error)) {
    if (error.code === "ERR_CANCELED") return "The check ran out of time before Linear answered";
    if (isResponseTooLargeError(error)) return "Linear's response was too large to read";
    if (error.code === "ECONNABORTED" || error.code === "ETIMEDOUT") {
      return `Linear did not respond within ${LINEAR_REQUEST_TIMEOUT_MS / 1000} seconds`;
    }

    const status = error.response?.status;
    if (status === 401) return "Linear rejected the connection's API key";
    if (status === 429) return "Linear is rate limiting the connection's API key";
    if (status) return `Linear responded with status ${status}`;
    if (error.code) return `Couldn't reach Linear (${error.code})`;
  }

  return "Couldn't reach Linear";
};

export const toLinearToolError = (error: unknown, identifier?: string) => {
  if (identifier && isLinearNotFoundError(error)) {
    return new RuleViolationError({ message: `${identifier} doesn't exist, or the Linear connection can't see it` });
  }
  return new RuleViolationError({ message: linearErrorMessage(error) });
};
