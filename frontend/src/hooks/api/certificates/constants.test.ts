import { describe, expect, test } from "vitest";

import { getSelfSignedDefaultSignatureReason } from "./constants";

describe("getSelfSignedDefaultSignatureReason", () => {
  test.each(["ML-DSA-65", "MLDSA65-ECDSA-P256-SHA512", "SLH-DSA-SHA2-128s"])(
    "blocks a %s default signature without a default key algorithm",
    (signatureAlgorithm) => {
      expect(getSelfSignedDefaultSignatureReason(signatureAlgorithm, undefined)).toMatch(
        /or remove the default signature algorithm\.$/
      );
    }
  );

  test.each(["RSA-SHA256", "ECDSA-SHA384"])(
    "allows a %s default signature",
    (signatureAlgorithm) => {
      expect(getSelfSignedDefaultSignatureReason(signatureAlgorithm, undefined)).toBeUndefined();
    }
  );

  test("allows any signature once a default key algorithm is set", () => {
    expect(getSelfSignedDefaultSignatureReason("SLH-DSA-SHA2-128s", "RSA_2048")).toBeUndefined();
  });
});
