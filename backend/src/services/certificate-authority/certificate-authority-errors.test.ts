import { BadRequestError, GatewayTransportError } from "@app/lib/errors";

import { caTlsVerificationError, isCaRequestNeverSent } from "./certificate-authority-errors";

describe("isCaRequestNeverSent", () => {
  test("a gateway transport error means the request never left", () => {
    expect(isCaRequestNeverSent(new GatewayTransportError({ message: "gateway down" }))).toBe(true);
  });

  test("a gateway transport error as the cause counts", () => {
    const error = new Error("wrapped", { cause: new GatewayTransportError({ message: "gateway down" }) });
    expect(isCaRequestNeverSent(error)).toBe(true);
  });

  test("ECONNREFUSED on the error counts", () => {
    expect(isCaRequestNeverSent(Object.assign(new Error("refused"), { code: "ECONNREFUSED" }))).toBe(true);
  });

  test("ECONNREFUSED on the cause counts", () => {
    const error = new Error("wrapped", { cause: Object.assign(new Error("refused"), { code: "ECONNREFUSED" }) });
    expect(isCaRequestNeverSent(error)).toBe(true);
  });

  test("ENOTFOUND does not count", () => {
    expect(isCaRequestNeverSent(Object.assign(new Error("not found"), { code: "ENOTFOUND" }))).toBe(false);
  });

  test("ECONNRESET does not count because the request may have been sent", () => {
    expect(isCaRequestNeverSent(Object.assign(new Error("reset"), { code: "ECONNRESET" }))).toBe(false);
  });

  test("a plain error does not count", () => {
    expect(isCaRequestNeverSent(new Error("boom"))).toBe(false);
    expect(isCaRequestNeverSent(new BadRequestError({ message: "bad" }))).toBe(false);
  });
});

describe("caTlsVerificationError", () => {
  test("a TLS verification code on the cause is a trust error naming the code", () => {
    const error = new Error("wrapped", { cause: Object.assign(new Error("expired"), { code: "CERT_HAS_EXPIRED" }) });
    expect(caTlsVerificationError("Venafi TPP", error)?.message).toContain("Venafi TPP (CERT_HAS_EXPIRED)");
  });

  test("the message carries only the caller's hint, so a connection without a trust setting isn't told to change one", () => {
    const error = Object.assign(new Error("expired"), { code: "CERT_HAS_EXPIRED" });
    expect(caTlsVerificationError("GoDaddy", error)?.message).toBe(
      "Infisical couldn't verify the HTTPS certificate of GoDaddy (CERT_HAS_EXPIRED), so the certificate request wasn't sent."
    );
    expect(
      caTlsVerificationError("Venafi TPP", error, "Check the certificate your Venafi TPP server presents.")?.message
    ).toBe(
      "Infisical couldn't verify the HTTPS certificate of Venafi TPP (CERT_HAS_EXPIRED), so the certificate request wasn't sent. Check the certificate your Venafi TPP server presents."
    );
  });

  test("a reset connection is not a TLS trust error", () => {
    expect(
      caTlsVerificationError("Venafi TPP", Object.assign(new Error("reset"), { code: "ECONNRESET" }))
    ).toBeUndefined();
  });
});
