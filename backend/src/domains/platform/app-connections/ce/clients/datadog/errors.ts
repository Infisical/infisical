import { AxiosError } from "axios";

type TDatadogJsonApiError = { detail?: string; title?: string; status?: string };

// Datadog v2 errors use JSON:API shape: { errors: [{ detail, title, status }] }.
// Surface the most actionable field; fall back to axios error.message.
export const datadogErrorMessage = (error: unknown): string => {
  if (error instanceof AxiosError) {
    const errors = (error.response?.data as { errors?: TDatadogJsonApiError[] } | undefined)?.errors;
    const first = errors?.[0];
    if (first?.detail) return first.detail;
    if (first?.title) return first.title;
    if (error.message) return error.message;
  }
  if (error instanceof Error && error.message) return error.message;
  return "Unknown error";
};
