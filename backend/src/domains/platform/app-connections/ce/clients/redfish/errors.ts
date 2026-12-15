// OpenSSL's FIPS provider refuses TLS 1.2 handshakes without Extended Master Secret (RFC 7627), which older BMC
// firmware does not negotiate. The raw error is an OpenSSL stack string, and it survives gateway error wrapping
// only as message text
export const redfishTlsErrorMessage = (error: unknown, hostname: string) => {
  if (!(error instanceof Error) || !error.message.includes("ems not enabled")) return undefined;

  return `Redfish service at '${hostname}' negotiated TLS 1.2 without Extended Master Secret, which FIPS mode does not allow. Enable TLS 1.3 on the server's management controller or update its firmware.`;
};
