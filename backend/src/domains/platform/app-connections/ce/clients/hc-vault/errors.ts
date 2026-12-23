import { AxiosError } from "axios";

import { isBadRequestError } from "@app/lib/errors/guards";

// Helper to check if error is a 404
export const isVault404Error = (error: unknown): boolean => {
  if (error && typeof error === "object" && "response" in error) {
    const axiosError = error as { response?: { status?: number } };
    return axiosError.response?.status === 404;
  }
  return false;
};

// Helper to check if error is 404 from gateway
export const isVaultGateway404Error = (error: unknown): boolean => {
  return isBadRequestError(error) && error.message?.includes("Request failed with status code 404");
};

export const isVaultGateway403Error = (error: unknown): boolean => {
  return isBadRequestError(error) && error.message?.includes("Request failed with status code 403");
};

export const isVaultGateway301Error = (error: unknown): boolean => {
  return isBadRequestError(error) && error.message?.includes("Request failed with status code 301");
};

export const isVaultStatusError = (error: unknown, status: 301 | 403 | 404): boolean =>
  (error instanceof AxiosError && error.response?.status === status) ||
  (isBadRequestError(error) && Boolean(error.message?.includes(`Request failed with status code ${status}`)));

// Helper to extract error message from Vault API errors
export const vaultErrorMessage = (error: unknown, fallback: string): string => {
  if (error instanceof AxiosError) {
    return (error.response?.data as { errors?: string[] })?.errors?.[0] || error.message || fallback;
  }
  return fallback;
};

// vault 1.0.0 does not support namespace root or /, responding with a 301 when the namespace header is sent.
// This sentinel signals the caller to retry the request without the X-Vault-Namespace header.
export class NamespaceHeaderNotSupportedError extends Error {
  constructor() {
    super("HashiCorp Vault rejected the namespace header");
    this.name = "NamespaceHeaderNotSupportedError";
  }
}
