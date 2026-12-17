import { describe, expect, it } from "vitest";

import { DnsRcode, DnsUpdateError, DnsUpdateErrorReason, TsigError } from "@app/lib/dns-update";

import { rfc2136ErrorMessage } from "./errors";

describe("rfc2136ErrorMessage", () => {
  const badSig = new DnsUpdateError({
    reason: DnsUpdateErrorReason.TsigRejected,
    message: "x",
    tsigError: TsigError.BadSig
  });
  const refused = new DnsUpdateError({ reason: DnsUpdateErrorReason.Rcode, message: "x", rcode: DnsRcode.Refused });
  const doubleEncoded = Buffer.from("c2VjcmV0LWtleS1mb3ItdGVzdHMtMTIzNDU2Nzg5MDEy").toString("base64");

  it("explains a key rejected without a TSIG error", () => {
    const bareRejection = new DnsUpdateError({ reason: DnsUpdateErrorReason.TsigRejected, message: "x" });
    expect(rfc2136ErrorMessage(bareRejection)).toMatch(/rejected the TSIG key/);
    expect(rfc2136ErrorMessage(bareRejection, doubleEncoded)).toMatch(/base64-encoded twice/);
  });

  it("adds the double-encoding hint only when the server rejected the key", () => {
    expect(rfc2136ErrorMessage(badSig, doubleEncoded)).toMatch(/base64-encoded twice/);
    expect(rfc2136ErrorMessage(refused, doubleEncoded)).toMatch(/base64-encoded twice/);
    expect(rfc2136ErrorMessage(badSig, "c2VjcmV0LWtleS1mb3ItdGVzdHMtMTIzNDU2Nzg5MDEy")).not.toMatch(/twice/);
    expect(
      rfc2136ErrorMessage(
        new DnsUpdateError({ reason: DnsUpdateErrorReason.Rcode, message: "x", rcode: DnsRcode.NotImp }),
        doubleEncoded
      )
    ).not.toMatch(/twice/);
  });
});
