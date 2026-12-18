import { RuleViolationError } from "@app/domains/lib/errors";

export const throwAdcsNetworkError = (error: Error) => {
  if (error.message.includes("ENOTFOUND")) {
    throw new RuleViolationError({
      message: "Cannot resolve ADCS server hostname. Please verify the URL is correct."
    });
  }
  if (error.message.includes("ECONNREFUSED")) {
    throw new RuleViolationError({
      message: "Connection refused by ADCS server. Please verify the server is running and accessible."
    });
  }
  if (error.message.includes("ETIMEDOUT") || error.message.includes("timeout")) {
    throw new RuleViolationError({
      message: "Connection timeout. Please verify the server is accessible and not blocked by firewall."
    });
  }
  if (error.message.includes("certificate") || error.message.includes("SSL") || error.message.includes("TLS")) {
    throw new RuleViolationError({
      message: `SSL/TLS certificate error: ${error.message}. This may indicate a certificate verification failure.`
    });
  }
  if (error.message.includes("DEPTH_ZERO_SELF_SIGNED_CERT")) {
    throw new RuleViolationError({
      message:
        "Self-signed certificate detected. Either provide the server's certificate or set 'sslRejectUnauthorized' to false."
    });
  }
  if (error.message.includes("UNABLE_TO_VERIFY_LEAF_SIGNATURE")) {
    throw new RuleViolationError({
      message: "Unable to verify certificate signature. Please provide the correct CA certificate."
    });
  }
};

export const describeAdcsValidationFailure = (error: unknown) => {
  let errorMessage = "Unable to validate ADCS connection.";
  if (error instanceof Error) {
    if (error.message.includes("401") || error.message.includes("Unauthorized")) {
      errorMessage = "NTLM authentication failed. Please verify your username, password, and domain are correct.";
    } else if (error.message.includes("ENOTFOUND") || error.message.includes("ECONNREFUSED")) {
      errorMessage = "Cannot connect to the ADCS server. Please verify the server URL is correct and accessible.";
    } else if (error.message.includes("timeout")) {
      errorMessage = "Connection to ADCS server timed out. Please verify the server is accessible.";
    } else if (
      error.message.includes("certificate") ||
      error.message.includes("SSL") ||
      error.message.includes("TLS") ||
      error.message.includes("DEPTH_ZERO_SELF_SIGNED_CERT") ||
      error.message.includes("UNABLE_TO_VERIFY_LEAF_SIGNATURE")
    ) {
      errorMessage = `SSL/TLS certificate error: ${error.message}. The server certificate may be self-signed or the CA certificate may be incorrect.`;
    }
  }

  return errorMessage;
};
