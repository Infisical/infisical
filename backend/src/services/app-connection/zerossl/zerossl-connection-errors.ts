import { AxiosError } from "axios";

export type TZeroSslErrorPayload = {
  success?: boolean;
  error?: {
    code?: number;
    type?: string;
    details?: Record<string, unknown>;
  };
};

export class ZeroSslApiError extends Error {
  readonly status?: number;

  readonly code?: number;

  constructor({ message, status, code }: { message: string; status?: number; code?: number }) {
    super(message);
    this.name = "ZeroSslApiError";
    this.status = status;
    this.code = code;
  }
}

export const parseZeroSslErrorPayload = (data: unknown): TZeroSslErrorPayload["error"] | undefined => {
  if (!data || typeof data !== "object") return undefined;
  const payload = data as TZeroSslErrorPayload;
  if (payload.success !== false) return undefined;
  return payload.error ?? {};
};

const formatZeroSslDetail = (errorObj: NonNullable<TZeroSslErrorPayload["error"]>): string => {
  if (errorObj.type) {
    return errorObj.code !== undefined ? `${errorObj.type} (code ${errorObj.code})` : errorObj.type;
  }
  if (errorObj.code !== undefined) {
    return `error code ${errorObj.code}`;
  }
  return "Unknown ZeroSSL API error";
};

export const assertZeroSslSuccessPayload = (data: unknown, action: string, status?: number): void => {
  const errObj = parseZeroSslErrorPayload(data);
  if (!errObj) return;

  throw new ZeroSslApiError({
    message: `ZeroSSL ${action} failed: ${formatZeroSslDetail(errObj)}`,
    status,
    code: errObj.code
  });
};

export const toZeroSslApiError = (error: unknown, action: string): ZeroSslApiError => {
  if (error instanceof ZeroSslApiError) return error;

  if (error instanceof AxiosError) {
    const status = error.response?.status;
    const errObj = parseZeroSslErrorPayload(error.response?.data);
    if (errObj) {
      return new ZeroSslApiError({
        message: `ZeroSSL ${action} failed: ${formatZeroSslDetail(errObj)}`,
        status,
        code: errObj.code
      });
    }
    const statusSuffix = status ? ` (HTTP ${status})` : "";
    const detail = error.code || error.message || "Request failed";
    return new ZeroSslApiError({
      message: `ZeroSSL ${action} failed${statusSuffix}: ${detail}`,
      status
    });
  }

  const message = error instanceof Error ? error.message : "Unknown error";
  return new ZeroSslApiError({
    message: `ZeroSSL ${action} failed: ${message}`
  });
};
