import { GitbeakerRequestError, GitbeakerRetryError } from "@gitbeaker/rest";
import { AxiosError, HttpStatusCode } from "axios";

import { ExternalSystemError, RuleViolationError } from "@app/domains/lib/errors";
import { RateLimitError } from "@app/lib/errors";
import { isInternalServerError } from "@app/lib/errors/guards";

export const gitLabErrorMessage = (error: unknown) => {
  if (!(error instanceof AxiosError)) return (error as Error)?.message || "Unknown error";

  const data = error.response?.data as { message?: unknown; error?: unknown; error_description?: unknown } | undefined;

  if (typeof data?.message === "string") return data.message;

  // validation failures come back as { message: { field: ["reason", ...] } }
  if (data?.message && typeof data.message === "object") {
    return Object.entries(data.message as Record<string, unknown>)
      .map(([field, reasons]) => `${field} ${Array.isArray(reasons) ? reasons.join(", ") : String(reasons)}`)
      .join("; ");
  }

  if (typeof data?.error_description === "string") return data.error_description;
  if (typeof data?.error === "string") return data.error;

  return error.response?.status ? `GitLab responded with status ${error.response.status}` : error.message;
};

export const throwGitLabListError = (error: unknown, resource: "groups" | "projects"): never => {
  // Gitbeaker retries 429 responses and exposes the final status only in the retry error's message.
  const isRateLimited =
    (error instanceof GitbeakerRequestError && error.cause?.response.status === HttpStatusCode.TooManyRequests) ||
    (error instanceof GitbeakerRetryError && /last status code: 429\b/.test(error.message));

  if (isRateLimited) {
    throw new RateLimitError({
      message: `GitLab rate limit reached while loading ${resource}. Wait a moment and try again.`
    });
  }

  if (error instanceof GitbeakerRequestError) {
    throw new RuleViolationError({
      message: `Failed to fetch GitLab ${resource}: ${error.message ?? "Unknown error"}${error.cause?.description && error.message !== "Unauthorized" ? `. Cause: ${error.cause.description}` : ""}`
    });
  }

  if (isInternalServerError(error)) {
    throw error;
  }

  throw new ExternalSystemError({
    message: `Unable to fetch GitLab ${resource}`
  });
};
