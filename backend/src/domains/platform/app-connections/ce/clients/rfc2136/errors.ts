import { isBase64 } from "@app/lib/base64";
import { DnsRcode, DnsUpdateError, DnsUpdateErrorReason, TsigError } from "@app/lib/dns-update";

const RCODE_MESSAGES: Partial<Record<DnsRcode, string>> = {
  [DnsRcode.FormErr]: "the DNS server could not parse the update request",
  [DnsRcode.ServFail]: "the DNS server failed to process the request",
  [DnsRcode.NotImp]: "the DNS server does not accept dynamic updates",
  // Servers reuse REFUSED and NOTAUTH for several causes (PowerDNS for a wrong secret or clock, Knot for an unknown
  // key or an ACL denial), so these name every cause rather than guess one
  [DnsRcode.Refused]:
    "the DNS server refused the update. Possible causes: wrong key name, secret or algorithm; the server's clock is more than 5 minutes off; the key isn't allowed to update this name; the server doesn't accept updates from Infisical's address; or Host isn't the zone's primary server",
  [DnsRcode.NotAuth]:
    "the DNS server did not accept the update for this zone. Possible causes: wrong zone; wrong key name or algorithm; or the key isn't allowed to update this name",
  [DnsRcode.NotZone]: "the record name is not inside the zone"
};

const TSIG_ERROR_MESSAGES: Partial<Record<TsigError, string>> = {
  [TsigError.BadKey]: "the DNS server does not recognize the TSIG key name or its algorithm",
  [TsigError.BadSig]: "the TSIG secret or algorithm does not match the key configured on the DNS server",
  [TsigError.BadTrunc]: "the DNS server rejected the TSIG signature length"
};

// A secret copied out of a Kubernetes Secret or a CI variable is often base64 of the base64 the server expects.
// Only a hint once the server rejects the key: a hand-made key can legitimately decode to base64-looking text.
const looksDoubleEncoded = (secret: string) => {
  const decoded = Buffer.from(secret, "base64").toString("latin1");
  return decoded.length >= 16 && isBase64(decoded);
};

const DOUBLE_ENCODED_HINT =
  ". The secret also looks base64-encoded twice; paste it exactly as it appears in the key file";

// Turns a protocol error into a sentence a DNS admin can act on; messages never include the secret.
export const rfc2136ErrorMessage = (error: unknown, tsigSecret?: string): string => {
  if (!(error instanceof DnsUpdateError)) return (error as Error)?.message || "unknown error";

  // PowerDNS reports a wrong secret as REFUSED to an update and a bare NOTAUTH to a query, rather than BADSIG
  const isKeyRejection =
    error.tsigError === TsigError.BadSig ||
    error.rcode === DnsRcode.Refused ||
    (error.reason === DnsUpdateErrorReason.TsigRejected && error.tsigError === undefined);
  if (isKeyRejection && tsigSecret && looksDoubleEncoded(tsigSecret)) {
    return `${rfc2136ErrorMessage(error)}${DOUBLE_ENCODED_HINT}`;
  }

  switch (error.reason) {
    case DnsUpdateErrorReason.TsigRejected:
      if (error.tsigError === TsigError.BadTime) {
        return `the DNS server rejected the request because its clock differs from Infisical's by more than 5 minutes${
          error.serverTime ? ` (server time ${new Date(error.serverTime * 1000).toISOString()})` : ""
        }`;
      }
      if (error.tsigError === undefined) {
        return "the DNS server rejected the TSIG key. Possible causes: wrong key name, secret or algorithm; or the server's clock is more than 5 minutes off";
      }
      return TSIG_ERROR_MESSAGES[error.tsigError as TsigError] ?? error.message;
    case DnsUpdateErrorReason.Rcode:
      return RCODE_MESSAGES[error.rcode as DnsRcode] ?? error.message;
    default:
      return error.message;
  }
};
