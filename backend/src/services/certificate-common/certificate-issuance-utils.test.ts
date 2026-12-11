import { TCertificateAuthorityWithAssociatedCa } from "@app/services/certificate-authority/certificate-authority-dal";
import { CertKeyAlgorithm, CertSignatureAlgorithm } from "@app/services/certificate/certificate-types";

import {
  ProfileDefaultSignatureAlgorithmError,
  resolveCsrSigningAlgorithm,
  validateAlgorithmCompatibility
} from "./certificate-issuance-utils";

const caWithKeyAlgorithm = (keyAlgorithm: CertKeyAlgorithm): TCertificateAuthorityWithAssociatedCa =>
  ({ internalCa: { keyAlgorithm } }) as unknown as TCertificateAuthorityWithAssociatedCa;

describe("validateAlgorithmCompatibility", () => {
  // Stored policies use both orderings for the same algorithm, so compatibility must match either.
  test.each(["SHA256-RSA", "RSA-SHA256"])("accepts RSA signature '%s' for an RSA CA", (sig) => {
    expect(() =>
      validateAlgorithmCompatibility(caWithKeyAlgorithm(CertKeyAlgorithm.RSA_2048), {
        algorithms: { signature: [sig] }
      })
    ).not.toThrow();
  });

  test.each(["SHA384-ECDSA", "ECDSA-SHA384"])("accepts ECDSA signature '%s' for an EC CA", (sig) => {
    expect(() =>
      validateAlgorithmCompatibility(caWithKeyAlgorithm(CertKeyAlgorithm.ECDSA_P384), {
        algorithms: { signature: [sig] }
      })
    ).not.toThrow();
  });

  test("rejects an ECDSA signature algorithm for an RSA CA", () => {
    expect(() =>
      validateAlgorithmCompatibility(caWithKeyAlgorithm(CertKeyAlgorithm.RSA_2048), {
        algorithms: { signature: ["SHA256-ECDSA"] }
      })
    ).toThrow();
  });

  test("rejects an RSA signature algorithm for an EC CA", () => {
    expect(() =>
      validateAlgorithmCompatibility(caWithKeyAlgorithm(CertKeyAlgorithm.ECDSA_P256), {
        algorithms: { signature: ["SHA256-RSA"] }
      })
    ).toThrow();
  });

  test("is a no-op when the template specifies no signature algorithms", () => {
    expect(() =>
      validateAlgorithmCompatibility(caWithKeyAlgorithm(CertKeyAlgorithm.RSA_2048), { algorithms: { signature: [] } })
    ).not.toThrow();
    expect(() => validateAlgorithmCompatibility(caWithKeyAlgorithm(CertKeyAlgorithm.RSA_2048), {})).not.toThrow();
  });
});

describe("resolveCsrSigningAlgorithm", () => {
  it("signs with the key source's required algorithm over the profile default and the CSR's", () => {
    expect(
      resolveCsrSigningAlgorithm({
        caKeyAlgorithm: CertKeyAlgorithm.ECDSA_P256,
        requiredSignatureAlgorithm: CertSignatureAlgorithm.ECDSA_SHA256,
        profileDefaultSignatureAlgorithm: CertSignatureAlgorithm.ECDSA_SHA384,
        csrSignatureAlgorithm: CertSignatureAlgorithm.ECDSA_SHA512
      })
    ).toBe(CertSignatureAlgorithm.ECDSA_SHA256);
  });

  it("signs with the profile default over a CSR algorithm the CA key could also produce", () => {
    expect(
      resolveCsrSigningAlgorithm({
        caKeyAlgorithm: CertKeyAlgorithm.RSA_4096,
        profileDefaultSignatureAlgorithm: CertSignatureAlgorithm.RSA_SHA512,
        csrSignatureAlgorithm: CertSignatureAlgorithm.RSA_SHA384
      })
    ).toBe(CertSignatureAlgorithm.RSA_SHA512);
  });

  it("refuses a profile default the CA key cannot sign, naming the default and the key", () => {
    const resolve = () =>
      resolveCsrSigningAlgorithm({
        caKeyAlgorithm: CertKeyAlgorithm.RSA_4096,
        profileDefaultSignatureAlgorithm: CertSignatureAlgorithm.ECDSA_SHA256,
        csrSignatureAlgorithm: CertSignatureAlgorithm.RSA_SHA384
      });

    expect(resolve).toThrow(ProfileDefaultSignatureAlgorithmError);
    expect(resolve).toThrow(
      "The certificate profile's default signature algorithm 'ECDSA-SHA256' is not compatible with the certificate authority's RSA_4096 key. Change the profile's default signature algorithm or remove it."
    );
  });

  it("keeps the CSR's algorithm when the CA key can produce it and the profile has no default", () => {
    expect(
      resolveCsrSigningAlgorithm({
        caKeyAlgorithm: CertKeyAlgorithm.RSA_4096,
        csrSignatureAlgorithm: CertSignatureAlgorithm.RSA_SHA384
      })
    ).toBe(CertSignatureAlgorithm.RSA_SHA384);
  });

  it.each([
    [CertSignatureAlgorithm.ECDSA_SHA256, CertKeyAlgorithm.RSA_4096, CertSignatureAlgorithm.RSA_SHA256],
    [CertSignatureAlgorithm.RSA_SHA256, CertKeyAlgorithm.ECDSA_P384, CertSignatureAlgorithm.ECDSA_SHA384],
    [CertSignatureAlgorithm.RSA_SHA256, CertKeyAlgorithm.ML_DSA_44, CertSignatureAlgorithm.ML_DSA_44],
    [CertSignatureAlgorithm.ML_DSA_65, CertKeyAlgorithm.ML_DSA_44, CertSignatureAlgorithm.ML_DSA_44]
  ])("falls back from a %s CSR to the default of a %s CA key", (csrSignatureAlgorithm, caKeyAlgorithm, expected) => {
    expect(resolveCsrSigningAlgorithm({ caKeyAlgorithm, csrSignatureAlgorithm })).toBe(expected);
  });
});
