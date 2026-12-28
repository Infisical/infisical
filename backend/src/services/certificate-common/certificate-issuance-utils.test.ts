import { TCertificateAuthorityWithAssociatedCa } from "@app/services/certificate-authority/certificate-authority-dal";
import { CertKeyAlgorithm, CertSignatureAlgorithm } from "@app/services/certificate/certificate-types";

import {
  assertSelfSignedSignatureMatchesKey,
  generateSelfSignedCertificate,
  getEffectiveAlgorithms,
  isSignatureAlgorithmCompatibleWithCaKey,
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

describe("isSignatureAlgorithmCompatibleWithCaKey with composite keys", () => {
  test("a composite CA signs only with its own composite algorithm, which an ECDSA CA cannot produce", () => {
    const isCompatible = isSignatureAlgorithmCompatibleWithCaKey;
    const caKey = CertKeyAlgorithm.MLDSA87_ECDSA_P384_SHA512;

    expect(isCompatible(CertSignatureAlgorithm.MLDSA87_ECDSA_P384_SHA512, caKey)).toBe(true);
    expect(isCompatible(CertSignatureAlgorithm.MLDSA65_ECDSA_P256_SHA512, caKey)).toBe(false);
    expect(isCompatible(CertSignatureAlgorithm.ECDSA_SHA384, caKey)).toBe(false);
    expect(isCompatible(CertSignatureAlgorithm.ML_DSA_87, caKey)).toBe(false);
    expect(isCompatible(CertSignatureAlgorithm.MLDSA87_ECDSA_P384_SHA512, CertKeyAlgorithm.ECDSA_P384)).toBe(false);
  });
});

describe("self-signed composite certificates", () => {
  it("defaults the signature algorithm of a composite key to the key's own algorithm", () => {
    expect(getEffectiveAlgorithms(undefined, CertKeyAlgorithm.MLDSA65_RSA3072_PSS_SHA512)).toEqual({
      signatureAlgorithm: CertSignatureAlgorithm.MLDSA65_RSA3072_PSS_SHA512,
      keyAlgorithm: CertKeyAlgorithm.MLDSA65_RSA3072_PSS_SHA512
    });
    expect(getEffectiveAlgorithms(undefined, CertKeyAlgorithm.ECDSA_P256).signatureAlgorithm).toBe(
      CertSignatureAlgorithm.RSA_SHA256
    );
  });

  it.each([CertSignatureAlgorithm.ML_DSA_65, CertSignatureAlgorithm.MLDSA65_ECDSA_P256_SHA512])(
    "issues a %s signature with the same-named key when no key algorithm is set",
    (signatureAlgorithm) => {
      expect(
        getEffectiveAlgorithms(signatureAlgorithm, undefined, undefined, undefined, { isSelfSigned: true })
      ).toEqual({
        signatureAlgorithm,
        keyAlgorithm: signatureAlgorithm
      });
    }
  );

  it("never takes a CA's post-quantum signature as the key of a CA-issued certificate", () => {
    expect(
      getEffectiveAlgorithms(undefined, undefined, CertSignatureAlgorithm.MLDSA65_ECDSA_P256_SHA512, undefined)
        .keyAlgorithm
    ).toBe(CertKeyAlgorithm.RSA_2048);
  });

  it("keeps the RSA 2048 fallback for a classical signature with no key algorithm", () => {
    expect(getEffectiveAlgorithms(CertSignatureAlgorithm.ECDSA_SHA256, undefined).keyAlgorithm).toBe(
      CertKeyAlgorithm.RSA_2048
    );
  });

  it("refuses a self-signed signature algorithm that is post-quantum and not the certificate's own key", () => {
    expect(() =>
      assertSelfSignedSignatureMatchesKey(CertSignatureAlgorithm.MLDSA44_ECDSA_P256_SHA256, CertKeyAlgorithm.RSA_2048)
    ).toThrow(/own RSA_2048 key, which can't produce a MLDSA44-ECDSA-P256-SHA256 signature/);
    expect(() =>
      assertSelfSignedSignatureMatchesKey(CertSignatureAlgorithm.ML_DSA_44, CertKeyAlgorithm.ML_DSA_65)
    ).toThrow(/can't produce a ML-DSA-44 signature/);
    expect(() =>
      assertSelfSignedSignatureMatchesKey(
        CertSignatureAlgorithm.MLDSA65_RSA3072_PSS_SHA512,
        CertKeyAlgorithm.MLDSA65_RSA3072_PSS_SHA512
      )
    ).not.toThrow();
    expect(() =>
      assertSelfSignedSignatureMatchesKey(CertSignatureAlgorithm.RSA_SHA256, CertKeyAlgorithm.ECDSA_P256)
    ).not.toThrow();
    expect(() => assertSelfSignedSignatureMatchesKey(undefined, CertKeyAlgorithm.ECDSA_P384)).not.toThrow();
  });

  it("refuses a composite key with a different signature algorithm", async () => {
    await expect(
      generateSelfSignedCertificate({
        certificateRequest: { commonName: "app.example.com", validity: { ttl: "1d" } } as never,
        effectiveSignatureAlgorithm: CertSignatureAlgorithm.RSA_SHA256,
        effectiveKeyAlgorithm: CertKeyAlgorithm.MLDSA65_RSA3072_PSS_SHA512
      })
    ).rejects.toThrow(/own MLDSA65-RSA3072-PSS-SHA512 key, which can't produce a RSA-SHA256 signature/);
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
