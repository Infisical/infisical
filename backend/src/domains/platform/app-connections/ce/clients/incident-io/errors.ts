import { isAxiosError } from "axios";

import { isBadRequestError } from "@app/lib/errors/guards";

export const INCIDENT_IO_REQUEST_TIMEOUT_MS = 15_000;
const INCIDENT_IO_MAX_ERROR_DETAIL_LENGTH = 300;

export const incidentIoErrorMessage = (error: unknown) => {
  if (isBadRequestError(error)) return error.message;

  if (isAxiosError(error)) {
    if (error.code === "ECONNABORTED" || error.code === "ETIMEDOUT") {
      return `incident.io did not respond within ${INCIDENT_IO_REQUEST_TIMEOUT_MS / 1000} seconds`;
    }

    const status = error.response?.status;
    if (status === 401) return "incident.io rejected the connection's API key";
    if (status === 403) {
      return "The connection's incident.io API key doesn't have permission for this. Give it the View on-call resources permission";
    }
    if (status === 429) return "incident.io is rate limiting the connection's API key";

    const errors = (error.response?.data as { errors?: unknown } | undefined)?.errors;
    const detail = (Array.isArray(errors) ? (errors as { message?: unknown }[]) : [])
      .map((entry) => entry?.message)
      .find((message): message is string => typeof message === "string" && Boolean(message.trim()));
    if (detail) return detail.slice(0, INCIDENT_IO_MAX_ERROR_DETAIL_LENGTH);

    if (status) return `incident.io responded with status ${status}`;
    if (error.code) return `Couldn't reach incident.io (${error.code})`;
  }

  return "Couldn't reach incident.io";
};
