import { HttpStatusCode, isAxiosError } from "axios";

import { RuleViolationError } from "@app/domains/lib/errors";
import { isBadRequestError } from "@app/lib/errors/guards";

// OpenSSL's FIPS provider refuses TLS 1.2 handshakes without Extended Master Secret (RFC 7627), which older BMC
// firmware does not negotiate. The raw error is an OpenSSL stack string, and it survives gateway error wrapping
// only as message text
export const redfishTlsErrorMessage = (error: unknown, hostname: string) => {
  if (!(error instanceof Error) || !error.message.includes("ems not enabled")) return undefined;

  return `Redfish service at '${hostname}' negotiated TLS 1.2 without Extended Master Secret, which FIPS mode does not allow. Enable TLS 1.3 on the server's management controller or update its firmware.`;
};

export const toRedfishValidationError = (error: unknown, hostname: string, requestTimeoutMs: number) => {
  const tlsErrorMessage = redfishTlsErrorMessage(error, hostname);
  if (tlsErrorMessage) {
    return new RuleViolationError({ message: `Unable to validate connection: ${tlsErrorMessage}` });
  }

  if (isBadRequestError(error)) return error;

  if (isAxiosError(error)) {
    if (error.code === "ECONNABORTED" || error.code === "ETIMEDOUT") {
      return new RuleViolationError({
        message: `Unable to validate connection: Redfish service at '${hostname}' did not respond within ${requestTimeoutMs / 1000} seconds.`
      });
    }
    if (error.response?.status === HttpStatusCode.Unauthorized) {
      return new RuleViolationError({
        message: `Unable to validate connection: Redfish service at '${hostname}' rejected the username or password.`
      });
    }
    if (error.response?.status === HttpStatusCode.Forbidden) {
      return new RuleViolationError({
        message: `Unable to validate connection: the account is not permitted to read accounts on '${hostname}'. Check the account's privileges.`
      });
    }
    if (error.response?.status === HttpStatusCode.NotFound) {
      return new RuleViolationError({
        message: `Unable to validate connection: '${hostname}' does not expose the Redfish account service. Verify the hostname points to a server management controller with Redfish enabled.`
      });
    }
    if (error.response) {
      return new RuleViolationError({
        message: `Unable to validate connection: Redfish service at '${hostname}' responded with status ${error.response.status}.`
      });
    }
  }

  return new RuleViolationError({
    message: `Unable to validate connection: ${error instanceof Error ? error.message : `verify that Redfish service at '${hostname}' is reachable`}`
  });
};
