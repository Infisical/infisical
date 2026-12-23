import RE2 from "re2";

import { GatewayTransportError } from "@app/lib/errors";
import { RETRYABLE_NETWORK_ERRORS } from "@app/lib/retry/network-errors";

export class PanOsApiError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PanOsApiError";
  }
}

const UNTRUSTED_TLS_CODES = new Set([
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "CERT_HAS_EXPIRED"
]);

const UNTRUSTED_TLS_PATTERN = new RE2(
  "self[- ]signed certificate|unable to verify the first certificate|unable to get local issuer|certificate has expired",
  "i"
);
const HOSTNAME_MISMATCH_PATTERN = new RE2("altnames|does not match certificate", "i");
const GATEWAY_TRANSPORT_PATTERN = new RE2("gateway mTLS", "i");
const UNREACHABLE_PATTERN = new RE2(
  [...RETRYABLE_NETWORK_ERRORS, "socket disconnected before secure TLS connection", "socket hang up"].join("|"),
  "i"
);

export const describePanOsError = (error: unknown) => {
  if (error instanceof PanOsApiError) return error.message;
  const code = (error as { code?: string })?.code;
  const detail = error instanceof Error ? error.message : "Unknown error";
  if (error instanceof GatewayTransportError || GATEWAY_TRANSPORT_PATTERN.test(detail)) {
    return "the gateway could not be reached. Check that the gateway is running and connected to its relay.";
  }
  if (code === "ERR_TLS_CERT_ALTNAME_INVALID" || HOSTNAME_MISMATCH_PATTERN.test(detail)) {
    return `the management interface's TLS certificate isn't issued to this hostname (${detail}). The PAN-OS default certificate is issued to the device's serial number. Connect with a name the certificate lists, install a different management certificate, or turn off Reject Unauthorized.`;
  }
  if ((code && UNTRUSTED_TLS_CODES.has(code)) || UNTRUSTED_TLS_PATTERN.test(detail)) {
    return `the management interface's TLS certificate is not trusted (${detail}). Add its CA certificate in the connection's SSL settings, or turn off Reject Unauthorized.`;
  }
  if (code === "ECONNABORTED") return "the request to PAN-OS timed out";
  if (UNREACHABLE_PATTERN.test(`${code ?? ""} ${detail}`)) {
    return `the management interface could not be reached (${detail}). Check the hostname and port, and that HTTPS management access is allowed from Infisical or the gateway.`;
  }
  return detail;
};
