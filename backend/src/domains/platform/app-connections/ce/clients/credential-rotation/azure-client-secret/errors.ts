import { AxiosError } from "axios";

import { RuleViolationError } from "@app/domains/lib/errors";

type AzureErrorResponse = { error: { message: string } };

// might be thrown if its a newly created client secret and it hasn't propagated yet.
// we need to retry in this case to give it some time
export const isInvalidClientSecretError = (error: unknown): boolean => {
  if (!(error instanceof AxiosError)) return false;
  const desc = (error.response?.data as { error_description?: string })?.error_description || "";
  return desc.includes("AADSTS7000215");
};

export const parseAzureError = (error: unknown, context: string): never => {
  if (error instanceof AxiosError) {
    let message: string | undefined;
    if (
      error.response?.data &&
      typeof error.response.data === "object" &&
      "error" in error.response.data &&
      typeof (error.response.data as AzureErrorResponse).error.message === "string"
    ) {
      message = (error.response.data as AzureErrorResponse).error.message;
    }
    throw new RuleViolationError({
      message: `${context}: ${message || error.message || "Unknown error"}`
    });
  }
  throw new RuleViolationError({
    message: `${context}: Unable to validate connection`
  });
};

export const isAzureConcurrentRequestError = (error: unknown): boolean => {
  if (!(error instanceof AxiosError)) return false;
  const message = (error.response?.data as AzureErrorResponse)?.error?.message || error.message || "";
  return message.includes("concurrent requests");
};
