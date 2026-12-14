import { FakeLicenseService } from "@app/domains/platform/license/ce/testing/fake-license-service";
import { crypto } from "@app/lib/crypto/cryptography";
import { BadRequestError } from "@app/lib/errors";
import { CertKeyAlgorithm } from "@app/services/certificate/certificate-types";

import { CertKeyUsageType } from "./certificate-constants";
import {
  assertCaCanIssueKeyAlgorithm,
  assertCompositeAlgorithmAvailable,
  assertKeyIssuable,
  assertSignatureOnlyKeyUsages,
  validatePqcLicense
} from "./certificate-utils";

describe("assertSignatureOnlyKeyUsages", () => {
  test("refuses non-signing usages for composite and ML-DSA keys but not for RSA keys", () => {
    const keyUsages = [CertKeyUsageType.DIGITAL_SIGNATURE, CertKeyUsageType.KEY_ENCIPHERMENT];

    expect(() => assertSignatureOnlyKeyUsages(CertKeyAlgorithm.MLDSA65_ECDSA_P256_SHA512, keyUsages)).toThrow(
      BadRequestError
    );
    expect(() => assertSignatureOnlyKeyUsages(CertKeyAlgorithm.ML_DSA_65, [CertKeyUsageType.ENCIPHER_ONLY])).toThrow(
      BadRequestError
    );
    expect(() => assertSignatureOnlyKeyUsages(CertKeyAlgorithm.RSA_2048, keyUsages)).not.toThrow();
  });
});

describe("assertCompositeAlgorithmAvailable", () => {
  test("refuses the Ed25519 combinations in FIPS mode and nothing else", () => {
    const isFipsModeEnabled = vi.spyOn(crypto, "isFipsModeEnabled").mockReturnValue(true);

    expect(() => assertCompositeAlgorithmAvailable(CertKeyAlgorithm.MLDSA44_ED25519_SHA512)).toThrow(BadRequestError);
    expect(() => assertCompositeAlgorithmAvailable(CertKeyAlgorithm.MLDSA65_RSA3072_PSS_SHA512)).not.toThrow();

    isFipsModeEnabled.mockReturnValue(false);
    expect(() => assertCompositeAlgorithmAvailable(CertKeyAlgorithm.MLDSA65_ED25519_SHA512)).not.toThrow();
    isFipsModeEnabled.mockRestore();
  });
});

describe("assertCaCanIssueKeyAlgorithm", () => {
  const assertIssuable = (caKeyAlgorithm: string | undefined, keyAlgorithm: string) =>
    assertCaCanIssueKeyAlgorithm({ caName: "issuing-ca", caKeyAlgorithm, keyAlgorithm });

  test("only a composite CA issues composite keys, and classical keys stay issuable", () => {
    const compositeKey = CertKeyAlgorithm.MLDSA65_ECDSA_P256_SHA512;
    const compositeCa = CertKeyAlgorithm.MLDSA87_ECDSA_P384_SHA512;

    [CertKeyAlgorithm.ECDSA_P384, CertKeyAlgorithm.ML_DSA_65, undefined].forEach((caKeyAlgorithm) =>
      expect(() => assertIssuable(caKeyAlgorithm, compositeKey)).toThrow(BadRequestError)
    );
    expect(() => assertIssuable(compositeCa, compositeKey)).not.toThrow();
    expect(() => assertIssuable(compositeCa, CertKeyAlgorithm.ECDSA_P384)).not.toThrow();
    expect(() => assertIssuable(CertKeyAlgorithm.RSA_2048, CertKeyAlgorithm.ECDSA_P384)).not.toThrow();
  });

  test("names the CA only when the caller may see it", () => {
    const refuse = (hideCaName?: boolean) => () =>
      assertCaCanIssueKeyAlgorithm({
        caName: "issuing-ca",
        caKeyAlgorithm: CertKeyAlgorithm.ECDSA_P256,
        keyAlgorithm: CertKeyAlgorithm.MLDSA65_ECDSA_P256_SHA512,
        hideCaName
      });

    expect(refuse()).toThrow("certificate authority 'issuing-ca'");
    expect(refuse(true)).toThrow("this profile's certificate authority uses");
    expect(refuse(true)).not.toThrow("issuing-ca");
  });
});

describe("assertKeyIssuable", () => {
  const compositeCa = CertKeyAlgorithm.MLDSA87_ECDSA_P384_SHA512;
  const keyEncipherment = [CertKeyUsageType.KEY_ENCIPHERMENT];

  test("checks a request with no key algorithm against the composite key it inherits from the CA", () => {
    expect(() =>
      assertKeyIssuable({
        caName: "issuing-ca",
        caKeyAlgorithm: compositeCa,
        keyAlgorithm: undefined,
        keyUsages: keyEncipherment
      })
    ).toThrow(
      /Key usages key_encipherment aren't valid for a \S+ key, because post-quantum and composite keys can only sign\. Request an RSA key, or remove those key usages\./
    );
    expect(() =>
      assertKeyIssuable({
        caName: "issuing-ca",
        caKeyAlgorithm: CertKeyAlgorithm.RSA_2048,
        keyAlgorithm: undefined,
        keyUsages: keyEncipherment
      })
    ).not.toThrow();
  });

  test("points Key Agreement to an ECDSA key, encipherment usages to an RSA key, and a mix to removing some", () => {
    const issue = (keyUsages: CertKeyUsageType[]) => () =>
      assertKeyIssuable({ caName: "issuing-ca", caKeyAlgorithm: compositeCa, keyAlgorithm: undefined, keyUsages });

    expect(issue([CertKeyUsageType.KEY_AGREEMENT])).toThrow(/Request an ECDSA key, or remove/);
    expect(issue([CertKeyUsageType.DATA_ENCIPHERMENT])).toThrow(/Request an RSA key, or remove/);
    expect(issue([CertKeyUsageType.KEY_ENCIPHERMENT, CertKeyUsageType.KEY_AGREEMENT])).toThrow(
      /No single key type allows all of them: \S+ need an RSA key and \S+ need an ECDSA key/
    );
  });

  test("refuses an inherited Ed25519 composite key in FIPS mode", () => {
    const isFipsModeEnabled = vi.spyOn(crypto, "isFipsModeEnabled").mockReturnValue(true);

    expect(() =>
      assertKeyIssuable({
        caName: "issuing-ca",
        caKeyAlgorithm: CertKeyAlgorithm.MLDSA65_ED25519_SHA512,
        keyAlgorithm: undefined
      })
    ).toThrow(/FIPS mode/);
    isFipsModeEnabled.mockRestore();
  });

  test("applies the CA rule unless the certificate is self-signed, even when the CA name is not known", () => {
    const compositeKey = CertKeyAlgorithm.MLDSA65_ECDSA_P256_SHA512;

    expect(() => assertKeyIssuable({ keyAlgorithm: compositeKey, isSelfSigned: true })).not.toThrow();
    expect(() =>
      assertKeyIssuable({ keyAlgorithm: compositeKey, keyUsages: keyEncipherment, isSelfSigned: true })
    ).toThrow(BadRequestError);
    expect(() =>
      assertKeyIssuable({ caName: "issuing-ca", caKeyAlgorithm: undefined, keyAlgorithm: compositeKey })
    ).toThrow(/Only a composite certificate authority/);
    expect(() => assertKeyIssuable({ caKeyAlgorithm: undefined, keyAlgorithm: compositeKey })).toThrow(
      /this profile's certificate authority is not one/
    );
  });
});

describe("validatePqcLicense", () => {
  test("refuses a composite key only on a plan without post-quantum certificates", async () => {
    const validate = (pkiPqc: boolean) =>
      validatePqcLicense({
        keyAlgorithm: CertKeyAlgorithm.MLDSA87_ECDSA_P384_SHA512,
        projectId: "project",
        projectDAL: { findById: vi.fn(async () => ({ id: "project", orgId: "org" })) } as never,
        licenseService: new FakeLicenseService().setPlan("org", { pkiPqc })
      });

    await expect(validate(false)).rejects.toThrow(BadRequestError);
    await expect(validate(true)).resolves.toBeUndefined();
  });
});
