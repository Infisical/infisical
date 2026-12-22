import { AxiosError } from "axios";

type TOpenAIErrorBody = { error?: { message?: string; code?: string | null } };

// An Axios error carries its request, and with it the admin API key in the Authorization header, and loggers print
// errors whole. Every admin API call converts its error to this, so only the status and OpenAI's own error leave.
export class OpenAIRequestError extends Error {
  status?: number;

  body?: TOpenAIErrorBody["error"];

  constructor(error: AxiosError) {
    const data = error.response?.data as TOpenAIErrorBody | undefined;
    const body = data && typeof data === "object" ? data.error : undefined;
    super(body?.message || error.message);
    this.name = "OpenAIRequestError";
    this.status = error.response?.status;
    this.body = body;
  }
}

export const toOpenAIRequestError = (error: unknown) =>
  error instanceof AxiosError ? new OpenAIRequestError(error) : error;

export const getOpenAIErrorStatus = (error: unknown) =>
  error instanceof OpenAIRequestError ? error.status : undefined;

export const getOpenAIErrorCode = (error: unknown) =>
  error instanceof OpenAIRequestError ? error.body?.code : undefined;

export const isOpenAIProjectArchivedError = (error: unknown) => getOpenAIErrorCode(error) === "project_archived";

export const isOpenAIAuthError = (error: unknown) => {
  const status = getOpenAIErrorStatus(error);
  return status === 401 || status === 403;
};

export const getOpenAIErrorMessage = (error: unknown) => {
  if (error instanceof OpenAIRequestError && error.body?.message) return error.body.message;
  if (error instanceof Error && error.message) return error.message;
  return "Unknown error";
};
