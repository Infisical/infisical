import { AxiosError } from "axios";

// The gateway proxy rewrites whatever a request throws, so Imperva's own status and message are
// carried out on this instead of on the AxiosError.
export class ImpervaRequestError extends Error {
  public readonly status?: number;

  constructor({ message, status }: { message: string; status?: number }) {
    super(message);
    this.name = "ImpervaRequestError";
    this.status = status;
  }
}

export type TImpervaApiError = {
  status?: number;
  title?: string;
  detail?: string;
  code?: string;
};

const IMPERVA_AUTH_GUIDANCE =
  "Check that the key is enabled under User Management > My Profile > API keys (Imperva creates keys disabled), that both the ID and the key were copied in full, that the key's role includes the Manage SSL Certificates permission, and that the account ID names an account the key can reach";

// Imperva reports errors three ways, and only errMsg says what a rejected credential got wrong.
export const extractImpervaErrorMessage = (error: unknown, fallback: string): string => {
  if (error instanceof AxiosError) {
    const data = error.response?.data as
      | { errors?: TImpervaApiError[]; message?: string; res_message?: string; errMsg?: string }
      | undefined;
    const apiError = data?.errors?.[0];
    const reported = apiError
      ? [apiError.title, apiError.detail].filter(Boolean).join(": ") || undefined
      : data?.res_message || data?.message || data?.errMsg;

    const status = error.response?.status;
    if (status === 401 || status === 403) {
      return `${reported ?? "Imperva rejected the API ID or API key"}. ${IMPERVA_AUTH_GUIDANCE}`;
    }
    if (reported) return reported;
    if (status === 404) {
      return "Imperva could not find the website. Check the website ID, and set the account ID on the connection if the website belongs to a sub-account";
    }
    if (status === 429) {
      return "Imperva rate limited the request, try again shortly";
    }
    return error.message;
  }
  if (error instanceof Error) return error.message;
  return fallback;
};

export const toImpervaRequestError = (error: unknown): Error => {
  if (error instanceof AxiosError) {
    return new ImpervaRequestError({
      message: extractImpervaErrorMessage(error, "Imperva rejected the request"),
      status: error.response?.status
    });
  }
  return error instanceof Error ? error : new Error(String(error));
};
