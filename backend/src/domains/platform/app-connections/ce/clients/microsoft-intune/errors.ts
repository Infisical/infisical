import { AxiosError } from "axios";

import { ExternalSystemError, RuleViolationError } from "@app/domains/lib/errors";
import { isBadRequestError } from "@app/lib/errors/guards";

import { TIntuneScepValidationResponse } from "../../models/providers/microsoft-intune/microsoft-intune-connection-types";

// Intune returns this (case-insensitively) in the `code` field when a SCEP request passes validation.
export const INTUNE_SUCCESS_CODE = "success";

export const assertIntuneNotificationAccepted = (data: TIntuneScepValidationResponse | undefined, action: string) => {
  if (data?.code && data.code.toLowerCase() !== INTUNE_SUCCESS_CODE) {
    throw new RuleViolationError({
      message: `Microsoft Intune rejected the SCEP ${action}: ${data.errorDescription || data.code}`
    });
  }
};

export const toIntuneDiscoveryError = (err: unknown, serviceLabel: string) => {
  if (isBadRequestError(err)) return err;
  if (err instanceof AxiosError) {
    return new RuleViolationError({
      message: `Failed to discover the Intune ${serviceLabel} service: ${
        (err.response?.data as { error?: { message?: string } })?.error?.message || err.message
      }`
    });
  }
  return new ExternalSystemError({ message: `Failed to discover the Intune ${serviceLabel} service` });
};
