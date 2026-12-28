import { RestError } from "@azure/storage-blob";
import { AxiosError } from "axios";

export const isAzureNetworkError = (error: unknown) =>
  (error instanceof RestError && !error.statusCode) ||
  (error instanceof AxiosError && !error.response) ||
  (error instanceof Error && error.name === "AbortError");

export const AZURE_KEY_AUTH_DISABLED_CODE = "KeyBasedAuthenticationNotPermitted";

export const describeAzureStorageError = (error: unknown) => {
  if (isAzureNetworkError(error)) return "the service could not be reached";
  if (error instanceof RestError) {
    return error.code ? `${error.code} (HTTP ${error.statusCode})` : `HTTP ${error.statusCode}`;
  }
  if (error instanceof AxiosError) {
    const data = error.response?.data as { error_description?: string } | undefined;
    return data?.error_description?.split("\r\n")[0] ?? error.message;
  }
  return (error as Error)?.message ?? "unknown error";
};
