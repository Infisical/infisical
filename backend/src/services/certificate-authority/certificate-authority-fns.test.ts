import { webcrypto } from "node:crypto";

import { AsnConvert } from "@peculiar/asn1-schema";
import { CRLNumber, id_ce_cRLNumber } from "@peculiar/asn1-x509";
import * as x509 from "@peculiar/x509";
import { beforeAll, describe, expect, it, vi } from "vitest";

import { TCertificateAuthorityCrossSignedCerts } from "@app/db/schemas";
import { EventType, TCreateAuditLogDTO } from "@app/ee/services/audit-log/audit-log-types";
import { KeyStorePrefixes } from "@app/keystore/keystore";
import { ActorType } from "@app/lib/auth/actor-types";
import { crypto as appCrypto } from "@app/lib/crypto/cryptography";
import { BadRequestError } from "@app/lib/errors";
import { ExecutionError, ResourceLockedError } from "@app/lib/red-lock";
import { CertSubjectAlternativeNameType } from "@app/services/certificate-common/certificate-constants";
import { CertKeyAlgorithm, CertSignatureAlgorithm, CertStatus } from "@app/services/certificate/certificate-types";
import { CertKeySource } from "@app/services/signer/signer-enums";

import { buildExternalCaSigner, buildLocalCaSigner } from "./ca-signer";
import { CaCrlRegenerationTrigger } from "./certificate-authority-enums";
import {
  buildAuthorityInfoAccessExtension,
  buildCaCrlParams,
  buildCrlDistributionPointUrls,
  buildIssuedCertificateChain,
  buildOcspResponderUrl,
  createDistinguishedName,
  createSerialNumber,
  extractDnParts,
  getActiveCaCertificate,
  getCrlNumber,
  getOrderCommonName,
  keyAlgorithmToAlgCfg,
  keyAlgorithmToDefaultSignatureAlgorithm,
  normalizeSubjectValue,
  rebuildCaCrl,
  rebuildCaCrlAfterChange,
  retypeSubjectName,
  signatureAlgorithmToAlgCfg
} from "./certificate-authority-fns";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() }
}));

// Helper to access properties on the union return type
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const asRecord = (obj: any) => obj as Record<string, unknown>;

describe("signatureAlgorithmToAlgCfg", () => {
  describe("unsupported formats", () => {
    it("should refuse a signature algorithm without a hash as a bad request", () => {
      expect(() => signatureAlgorithmToAlgCfg("RSA", CertKeyAlgorithm.RSA_2048)).toThrow(BadRequestError);
      expect(() => signatureAlgorithmToAlgCfg("RSA", CertKeyAlgorithm.RSA_2048)).toThrow(
        "Signature algorithm 'RSA' is not in a supported format. Use the form <KEY>-<HASH>, such as RSA-SHA256 or ECDSA-SHA384, or an ML-DSA or SLH-DSA algorithm."
      );
    });

    it("should refuse an unknown hash as a bad request", () => {
      expect(() => signatureAlgorithmToAlgCfg("RSA-MD5", CertKeyAlgorithm.RSA_2048)).toThrow(
        "Hash 'MD5' in signature algorithm 'RSA-MD5' is not supported. Supported hashes: SHA1, SHA224, SHA256, SHA384, SHA512, SHA3224, SHA3256, SHA3384, SHA3512."
      );
    });
  });

  describe("RSA algorithms", () => {
    it("should handle RSA-SHA256 correctly", () => {
      const result = signatureAlgorithmToAlgCfg("RSA-SHA256", CertKeyAlgorithm.RSA_2048);

      expect(result).toEqual({
        name: "RSASSA-PKCS1-v1_5",
        hash: "SHA-256",
        publicExponent: new Uint8Array([1, 0, 1]),
        modulusLength: 2048
      });
    });

    it("should handle RSA-SHA384 correctly", () => {
      const result = signatureAlgorithmToAlgCfg("RSA-SHA384", CertKeyAlgorithm.RSA_4096);

      expect(result).toEqual({
        name: "RSASSA-PKCS1-v1_5",
        hash: "SHA-384",
        publicExponent: new Uint8Array([1, 0, 1]),
        modulusLength: 4096
      });
    });

    it("should handle RSA-SHA256 with RSA_3072 correctly", () => {
      const result = signatureAlgorithmToAlgCfg("RSA-SHA256", CertKeyAlgorithm.RSA_3072);

      expect(result).toEqual({
        name: "RSASSA-PKCS1-v1_5",
        hash: "SHA-256",
        publicExponent: new Uint8Array([1, 0, 1]),
        modulusLength: 3072
      });
    });

    it("should handle RSA-SHA512 correctly", () => {
      const result = signatureAlgorithmToAlgCfg("RSA-SHA512", CertKeyAlgorithm.RSA_2048);

      expect(result).toEqual({
        name: "RSASSA-PKCS1-v1_5",
        hash: "SHA-512",
        publicExponent: new Uint8Array([1, 0, 1]),
        modulusLength: 2048
      });
    });
  });

  describe("ECDSA algorithms", () => {
    it("should handle ECDSA-SHA256 with P-256 curve", () => {
      const result = signatureAlgorithmToAlgCfg("ECDSA-SHA256", CertKeyAlgorithm.ECDSA_P256);

      expect(result).toEqual({
        name: "ECDSA",
        namedCurve: "P-256",
        hash: "SHA-256"
      });
    });

    it("should handle ECDSA-SHA384 with P-384 curve", () => {
      const result = signatureAlgorithmToAlgCfg("ECDSA-SHA384", CertKeyAlgorithm.ECDSA_P384);

      expect(result).toEqual({
        name: "ECDSA",
        namedCurve: "P-384",
        hash: "SHA-384"
      });
    });

    it("should handle ECDSA-SHA256 with EC_prime256v1 string format", () => {
      const result = signatureAlgorithmToAlgCfg("ECDSA-SHA256", "EC_prime256v1");

      expect(result).toEqual({
        name: "ECDSA",
        namedCurve: "P-256",
        hash: "SHA-256"
      });
    });

    it("should handle ECDSA-SHA384 with EC_secp384r1 string format", () => {
      const result = signatureAlgorithmToAlgCfg("ECDSA-SHA384", "EC_secp384r1");

      expect(result).toEqual({
        name: "ECDSA",
        namedCurve: "P-384",
        hash: "SHA-384"
      });
    });
  });

  describe("hash format normalization", () => {
    it("should normalize SHA256 to SHA-256", () => {
      const result = signatureAlgorithmToAlgCfg("RSA-SHA256", CertKeyAlgorithm.RSA_2048);
      expect(asRecord(result).hash).toBe("SHA-256");
    });

    it("should normalize SHA384 to SHA-384", () => {
      const result = signatureAlgorithmToAlgCfg("ECDSA-SHA384", CertKeyAlgorithm.ECDSA_P384);
      expect(asRecord(result).hash).toBe("SHA-384");
    });

    it("should normalize SHA512 to SHA-512", () => {
      const result = signatureAlgorithmToAlgCfg("RSA-SHA512", CertKeyAlgorithm.RSA_4096);
      expect(asRecord(result).hash).toBe("SHA-512");
    });

    it("should handle SHA1 format", () => {
      const result = signatureAlgorithmToAlgCfg("RSA-SHA1", CertKeyAlgorithm.RSA_2048);
      expect(asRecord(result).hash).toBe("SHA-1");
    });

    it("should handle SHA224 format", () => {
      const result = signatureAlgorithmToAlgCfg("ECDSA-SHA224", CertKeyAlgorithm.ECDSA_P256);
      expect(asRecord(result).hash).toBe("SHA-224");
    });

    it("should handle case insensitive hash normalization", () => {
      const result = signatureAlgorithmToAlgCfg("RSA-sha256", CertKeyAlgorithm.RSA_2048);
      expect(asRecord(result).hash).toBe("SHA-256");
    });

    it("should handle already normalized hash formats", () => {
      const result = signatureAlgorithmToAlgCfg("ECDSA-SHA256", CertKeyAlgorithm.ECDSA_P256);
      expect(asRecord(result).hash).toBe("SHA-256");
    });

    it("should handle SHA-3 family hashes", () => {
      const result = signatureAlgorithmToAlgCfg("RSA-SHA3256", CertKeyAlgorithm.RSA_2048);
      expect(asRecord(result).hash).toBe("SHA3-256");
    });
  });

  describe("dynamic key algorithm support", () => {
    it("should support future RSA key sizes", () => {
      const result = signatureAlgorithmToAlgCfg("RSA-SHA256", "RSA_8192");

      expect(result.name).toBe("RSASSA-PKCS1-v1_5");
      expect(asRecord(result).hash).toBe("SHA-256");
    });

    it("should support future EC curves", () => {
      const result = signatureAlgorithmToAlgCfg("ECDSA-SHA256", "EC_secp521r1");

      expect(result.name).toBe("ECDSA");
      expect(asRecord(result).namedCurve).toBe("P-521");
      expect(asRecord(result).hash).toBe("SHA-256");
    });

    it("should support EC_P384 string format", () => {
      const result = signatureAlgorithmToAlgCfg("ECDSA-SHA384", "EC_P384");

      expect(result).toEqual({
        name: "ECDSA",
        namedCurve: "P-384",
        hash: "SHA-384"
      });
    });
  });

  describe("ML-DSA (post-quantum) algorithms", () => {
    it("should handle ML-DSA-44 as a pure signature scheme", () => {
      const result = signatureAlgorithmToAlgCfg("ML-DSA-44", CertKeyAlgorithm.ML_DSA_44);
      expect(result.name).toBe("ML-DSA-44");
    });

    it("should handle ML-DSA-65 as a pure signature scheme", () => {
      const result = signatureAlgorithmToAlgCfg("ML-DSA-65", CertKeyAlgorithm.ML_DSA_65);
      expect(result.name).toBe("ML-DSA-65");
    });

    it("should handle ML-DSA-87 as a pure signature scheme", () => {
      const result = signatureAlgorithmToAlgCfg("ML-DSA-87", CertKeyAlgorithm.ML_DSA_87);
      expect(result.name).toBe("ML-DSA-87");
    });

    it("should return early for ML-DSA without parsing as hash-based algorithm", () => {
      // ML-DSA-44 should NOT be split on "-" and processed as "ML" + "DSA-44"
      const result = signatureAlgorithmToAlgCfg("ML-DSA-87", CertKeyAlgorithm.RSA_2048);
      expect(result.name).toBe("ML-DSA-87");
    });
  });
});

describe("keyAlgorithmToDefaultSignatureAlgorithm", () => {
  it.each(Object.values(CertKeyAlgorithm))("names the algorithm a %s CA signs with by default", (keyAlgorithm) => {
    const signatureAlgorithm = keyAlgorithmToDefaultSignatureAlgorithm(keyAlgorithm);

    expect(Object.values(CertSignatureAlgorithm)).toContain(signatureAlgorithm);
    expect(signatureAlgorithmToAlgCfg(signatureAlgorithm, keyAlgorithm)).toEqual(keyAlgorithmToAlgCfg(keyAlgorithm));
  });
});

describe("buildCrlDistributionPointUrls", () => {
  const managedUrl = "https://infisical.example.com/api/v1/cert-manager/crl/123/der";

  it("should include managed URL by default", () => {
    const result = buildCrlDistributionPointUrls(managedUrl, null);
    expect(result).toEqual([managedUrl]);
  });

  it("should include managed URL and custom URLs", () => {
    const customUrls = ["https://crl.example.com/ca.crl", "https://crl2.example.com/ca.crl"];
    const result = buildCrlDistributionPointUrls(managedUrl, customUrls);
    expect(result).toEqual([managedUrl, ...customUrls]);
  });

  it("should deduplicate URLs", () => {
    const customUrls = [managedUrl];
    const result = buildCrlDistributionPointUrls(managedUrl, customUrls);
    expect(result).toEqual([managedUrl]);
  });

  it("should exclude managed URL when disableManagedUrl is true", () => {
    const customUrls = ["https://crl.example.com/ca.crl"];
    const result = buildCrlDistributionPointUrls(managedUrl, customUrls, true);
    expect(result).toEqual(customUrls);
    expect(result).not.toContain(managedUrl);
  });

  it("should return empty array when disableManagedUrl is true and no custom URLs", () => {
    const result = buildCrlDistributionPointUrls(managedUrl, null, true);
    expect(result).toEqual([]);
  });

  it("should return empty array when disableManagedUrl is true and custom URLs is undefined", () => {
    const result = buildCrlDistributionPointUrls(managedUrl, undefined, true);
    expect(result).toEqual([]);
  });

  it("should include managed URL when disableManagedUrl is false", () => {
    const result = buildCrlDistributionPointUrls(managedUrl, null, false);
    expect(result).toEqual([managedUrl]);
  });

  it("should include managed URL when disableManagedUrl is undefined", () => {
    const result = buildCrlDistributionPointUrls(managedUrl, null, undefined);
    expect(result).toEqual([managedUrl]);
  });
});

describe("createDistinguishedName", () => {
  it("should build a DN with only the standard attributes", () => {
    const dn = createDistinguishedName({ commonName: "example.com", organization: "Acme" });
    expect(dn.toString()).toBe("O=Acme, CN=example.com");
  });

  it("should encode the domain component chain root first, ahead of the other attributes", () => {
    const dn = createDistinguishedName({
      commonName: "auth-AD-MANAGER02-CA",
      domainComponents: ["app", "example", "auth"]
    });
    expect(dn.toString()).toBe("DC=auth, DC=example, DC=app, CN=auth-AD-MANAGER02-CA");
  });

  it("should skip empty domain component values", () => {
    const dn = createDistinguishedName({
      commonName: "host",
      domainComponents: ["app", "", "auth"]
    });
    expect(dn.toString()).toBe("DC=auth, DC=app, CN=host");
  });

  it("should omit DC RDNs when no domain components are provided", () => {
    const dn = createDistinguishedName({ commonName: "host" });
    expect(dn.toString()).toBe("CN=host");
  });

  it("should keep a value starting with # literal instead of decoding it as DER", () => {
    const hexDerOfWildcard = "#0c0d2a2e6578616d706c652e636f6d";
    const dn = createDistinguishedName({ commonName: hexDerOfWildcard, organization: "#Acme" });
    const encoded = new x509.Name(dn.toArrayBuffer());
    expect(encoded.getField("CN")).toEqual([hexDerOfWildcard]);
    expect(encoded.getField("O")).toEqual(["#Acme"]);
  });
});

describe("createDistinguishedName encoding", () => {
  // The encoding signing used before: the DN text createDistinguishedName returned, parsed again.
  const legacyEncoding = (parts: Record<string, string>) => {
    const jsonName = Object.entries(parts).map(([type, value]) => ({
      [type]: [value.startsWith("#") ? `\\${value}` : value]
    }));
    return Buffer.from(new x509.Name(new x509.Name(jsonName).toString()).toArrayBuffer()).toString("hex");
  };
  const encode = (name: x509.Name) => Buffer.from(name.toArrayBuffer()).toString("hex");

  it.each([
    [{ CN: "api.example.com" }, { commonName: "api.example.com" }],
    [
      { O: "Acme, Inc.", CN: "host" },
      { organization: "Acme, Inc.", commonName: "host" }
    ],
    [
      { O: "Acme\\, Inc.", CN: "host" },
      { organization: "Acme\\, Inc.", commonName: "host" }
    ],
    [
      { O: '"Acme, Inc."', CN: "host" },
      { organization: '"Acme, Inc."', commonName: "host" }
    ],
    [
      { O: "Société Générale", CN: "host" },
      { organization: "Société Générale", commonName: "host" }
    ],
    [
      { C: "US", ST: "California", L: "San Francisco" },
      { country: "US", province: "California", locality: "San Francisco" }
    ],
    [
      { DC: "com", CN: "host" },
      { domainComponents: ["com"], commonName: "host" }
    ],
    [
      { OU: "a+b=c;d<e>", CN: "host" },
      { ou: "a+b=c;d<e>", commonName: "host" }
    ]
  ])("encodes ordinary values as signing did before (%o)", (legacyParts, parts) => {
    expect(encode(createDistinguishedName(parts))).toBe(legacyEncoding(legacyParts));
  });

  it("keeps an escaped payload inside one attribute instead of adding a second common name", () => {
    const name = new x509.Name(
      createDistinguishedName({
        organization: "Org\\0a\\0aCN=#0c0d2a2e6578616d706c652e636f6d",
        commonName: "host"
      }).toArrayBuffer()
    );

    expect(name.getField("CN")).toEqual(["host"]);
    expect(name.getField("O")).toEqual(["Org\n\nCN=#0c0d2a2e6578616d706c652e636f6d"]);
  });

  it("signs a quoted section once, as the policy checks it", () => {
    const name = createDistinguishedName({ commonName: 'workload-"admin.example.test"' });

    expect(name.getField("CN")).toEqual(["admin.example.test"]);
    expect(normalizeSubjectValue('workload-"admin.example.test"')).toBe("admin.example.test");
  });

  it("checks a value with an empty quoted section as sent, since x509 can't read it", () => {
    expect(normalizeSubjectValue('a""b')).toBe('a""b');
  });

  it("refuses a non-ASCII domain component, which IA5String can't carry", () => {
    expect(() => createDistinguishedName({ commonName: "host", domainComponents: ["bücher"] })).toThrow(
      BadRequestError
    );
  });
});

describe("retypeSubjectName", () => {
  it("encodes a CSR subject as parsing its DN text did, without reading the values again", async () => {
    const keys = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    const subject = new x509.Name([
      { "2.5.4.10": [{ utf8String: "Acme, Inc." }] },
      { "2.5.4.11": [{ utf8String: "Société" }] },
      { "2.5.4.3": [{ utf8String: "api.example.com" }] }
    ]);
    const csr = await x509.Pkcs10CertificateRequestGenerator.create({
      name: subject,
      keys,
      signingAlgorithm: { name: "ECDSA", hash: "SHA-256" }
    });

    const retyped = retypeSubjectName(csr.subjectName);

    expect(Buffer.from(retyped.toArrayBuffer()).toString("hex")).toBe(
      Buffer.from(new x509.Name(csr.subject).toArrayBuffer()).toString("hex")
    );
  });

  it("keeps a quoted value as the CSR encodes it", async () => {
    const keys = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    const csr = await x509.Pkcs10CertificateRequestGenerator.create({
      name: new x509.Name([{ "2.5.4.3": [{ utf8String: 'workload-"admin.example.test"' }] }]),
      keys,
      signingAlgorithm: { name: "ECDSA", hash: "SHA-256" }
    });

    expect(retypeSubjectName(csr.subjectName).getField("CN")).toEqual(['workload-"admin.example.test"']);
  });

  it("refuses a non-ASCII domain component but not a non-ASCII email address attribute", async () => {
    const keys = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    const csrWith = (attribute: string, value: string) =>
      x509.Pkcs10CertificateRequestGenerator.create({
        name: new x509.Name([{ [attribute]: [{ utf8String: value }] }]),
        keys,
        signingAlgorithm: { name: "ECDSA", hash: "SHA-256" }
      });

    const emailCsr = await csrWith("1.2.840.113549.1.9.1", "josé@example.com");
    expect(() => retypeSubjectName(emailCsr.subjectName)).not.toThrow();
    const dcCsr = await csrWith("0.9.2342.19200300.100.1.25", "bücher");
    expect(() => retypeSubjectName(dcCsr.subjectName)).toThrow(
      "The domain component 'bücher' has non-ASCII characters, which a certificate can't carry. Issue the certificate again with it in punycode: 'xn--bcher-kva'."
    );
  });
});

describe("extractDnParts", () => {
  const parse = (dn: string) => extractDnParts(new x509.Name(dn));

  it("should read a root-first chain in display order", () => {
    expect(parse("DC=com, DC=example, DC=corp, CN=host").domainComponents).toEqual(["corp", "example", "com"]);
  });

  it("should read a chain encoded leaf first as the chain those bytes denote", () => {
    expect(parse("CN=host, DC=corp, DC=example, DC=com").domainComponents).toEqual(["com", "example", "corp"]);
  });

  it("should read a chain carrying no other attributes as root first", () => {
    expect(parse("DC=com, DC=example, DC=corp").domainComponents).toEqual(["corp", "example", "com"]);
  });

  it("should read a chain sitting before the organization attributes as root first", () => {
    expect(parse("DC=com, DC=corp, O=Acme, OU=Eng").domainComponents).toEqual(["corp", "com"]);
  });

  it("should read a single component the same either way", () => {
    expect(parse("DC=com, CN=host").domainComponents).toEqual(["com"]);
    expect(parse("CN=host, DC=com").domainComponents).toEqual(["com"]);
  });

  it("should round-trip a chain through createDistinguishedName", () => {
    const domainComponents = ["corp", "example", "com"];
    expect(
      parse(createDistinguishedName({ commonName: "host", domainComponents }).toString()).domainComponents
    ).toEqual(domainComponents);
  });

  it("should leave domain components undefined when the DN carries none", () => {
    expect(parse("CN=host, O=Acme").domainComponents).toBeUndefined();
  });

  it("should read the remaining attributes alongside the chain", () => {
    const parts = parse("DC=com, DC=corp, O=Acme, OU=Eng, CN=host");
    expect(parts.commonName).toBe("host");
    expect(parts.organization).toBe("Acme");
    expect(parts.ou).toBe("Eng");
    expect(parts.domainComponents).toEqual(["corp", "com"]);
  });
});

describe("buildOcspResponderUrl", () => {
  it("should build the managed responder URL from the site URL and CA id", () => {
    expect(buildOcspResponderUrl("https://app.infisical.com", "ca-123")).toBe(
      "https://app.infisical.com/api/v1/cert-manager/ocsp/ca-123"
    );
  });
});

describe("buildAuthorityInfoAccessExtension", () => {
  const caIssuerUrl = "https://app.infisical.com/api/v1/cert-manager/ca/internal/ca-123/certificates/c-1/der";
  const ocspResponderUrl = "https://app.infisical.com/api/v1/cert-manager/ocsp/ca-123";

  it("should emit only caIssuers when no responder URL is given", () => {
    const parsed = new x509.AuthorityInfoAccessExtension(buildAuthorityInfoAccessExtension({ caIssuerUrl }).rawData);

    expect(parsed.caIssuers?.map((name) => name.value)).toEqual([caIssuerUrl]);
    expect(parsed.ocsp ?? []).toHaveLength(0);
  });

  it("should emit both accessMethods when a responder URL is given", () => {
    const parsed = new x509.AuthorityInfoAccessExtension(
      buildAuthorityInfoAccessExtension({ caIssuerUrl, ocspResponderUrl }).rawData
    );

    expect(parsed.caIssuers?.map((name) => name.value)).toEqual([caIssuerUrl]);
    expect(parsed.ocsp?.map((name) => name.value)).toEqual([ocspResponderUrl]);
  });

  it("should treat a null responder URL the same as omitting it", () => {
    const parsed = new x509.AuthorityInfoAccessExtension(
      buildAuthorityInfoAccessExtension({ caIssuerUrl, ocspResponderUrl: null }).rawData
    );

    expect(parsed.ocsp ?? []).toHaveLength(0);
  });
});

const EC_SIGNING_ALGORITHM = { name: "ECDSA", hash: "SHA-256" } as Algorithm;
const EC_KEY_PARAMS = { name: "ECDSA", namedCurve: "P-256" };
const DAY_MS = 24 * 60 * 60 * 1000;
const CA_DN = "CN=CRL Test CA";

const generateCaKeys = () =>
  webcrypto.subtle.generateKey(EC_KEY_PARAMS, true, ["sign", "verify"]) as Promise<CryptoKeyPair>;

const readAuthorityKeyId = (crl: x509.X509Crl) => crl.getExtension(x509.AuthorityKeyIdentifierExtension)?.keyId;

const subjectKeyIdOf = async (publicKey: CryptoKey) =>
  (await x509.SubjectKeyIdentifierExtension.create(publicKey)).keyId;

describe("buildCaCrlParams", () => {
  let caKeys: CryptoKeyPair;

  beforeAll(async () => {
    x509.cryptoProvider.set(webcrypto as unknown as Crypto);
    caKeys = await generateCaKeys();
  });

  const build = (overrides: Partial<Parameters<typeof buildCaCrlParams>[0]> = {}) =>
    buildCaCrlParams({
      issuer: CA_DN,
      caPublicKey: caKeys.publicKey,
      crlNumber: 1,
      crlValidityDays: 30,
      entries: [],
      ...overrides
    });

  it("should set nextUpdate the configured number of days after thisUpdate", async () => {
    const params = await build({ crlValidityDays: 30 });
    expect(params.nextUpdate.getTime() - params.thisUpdate.getTime()).toBeGreaterThanOrEqual(
      30 * DAY_MS - 60 * 60 * 1000
    );
    expect(params.nextUpdate.getTime() - params.thisUpdate.getTime()).toBeLessThanOrEqual(30 * DAY_MS + 60 * 60 * 1000);
  });

  it("should cap nextUpdate at the CA certificate's notAfter", async () => {
    const caNotAfter = new Date(Date.now() + 5 * DAY_MS);
    const params = await build({ crlValidityDays: 30, caNotAfter });
    expect(params.nextUpdate).toEqual(caNotAfter);
  });

  it("should refuse to sign a CRL for a CA whose certificate has expired", async () => {
    await expect(build({ caNotAfter: new Date(Date.now() - DAY_MS) })).rejects.toBeInstanceOf(BadRequestError);
  });

  it("should keep the full validity when the CA outlives it", async () => {
    const caNotAfter = new Date(Date.now() + 365 * DAY_MS);
    const params = await build({ crlValidityDays: 1, caNotAfter });
    expect(params.nextUpdate.getTime()).toBeLessThan(caNotAfter.getTime());
    expect(params.nextUpdate.getTime() - params.thisUpdate.getTime()).toBeLessThanOrEqual(DAY_MS + 60 * 60 * 1000);
  });

  it("should sign the CRL number and an authority key identifier matching the CA's subject key identifier", async () => {
    const signer = buildLocalCaSigner({ ...caKeys, signingAlgorithm: EC_SIGNING_ALGORITHM });
    const crl = await signer.createCrl(await build({ crlNumber: 42 }));

    expect(getCrlNumber(crl)).toBe(42);
    expect(readAuthorityKeyId(crl)).toBe(await subjectKeyIdOf(caKeys.publicKey));
    expect(await crl.verify({ publicKey: caKeys.publicKey })).toBe(true);
  });

  it("should take the authority key identifier from the installed CA certificate when its SKI differs from the key", async () => {
    const externalSki = "0a0b0c0d0e0f";
    const caCertificate = await x509.X509CertificateGenerator.createSelfSigned({
      name: CA_DN,
      keys: caKeys,
      signingAlgorithm: EC_SIGNING_ALGORITHM,
      notBefore: new Date(Date.now() - DAY_MS),
      notAfter: new Date(Date.now() + 365 * DAY_MS),
      extensions: [new x509.SubjectKeyIdentifierExtension(externalSki)]
    });
    const signer = buildLocalCaSigner({ ...caKeys, signingAlgorithm: EC_SIGNING_ALGORITHM });
    const crl = await signer.createCrl(await build({ caCertificate }));

    expect(readAuthorityKeyId(crl)).toBe(externalSki);
    expect(await crl.verify({ publicKey: caKeys.publicKey })).toBe(true);
  });

  it("should carry both extensions through an external key signer, whose structure is built with a throwaway key", async () => {
    const signer = buildExternalCaSigner({
      caPublicKey: caKeys.publicKey,
      signingAlgorithm: EC_SIGNING_ALGORITHM,
      generateEphemeralKey: generateCaKeys,
      signTbs: buildLocalCaSigner({ ...caKeys, signingAlgorithm: EC_SIGNING_ALGORITHM }).signTbs
    });
    const crl = await signer.createCrl(await build({ crlNumber: 7 }));

    expect(getCrlNumber(crl)).toBe(7);
    expect(readAuthorityKeyId(crl)).toBe(await subjectKeyIdOf(caKeys.publicKey));
    expect(await crl.verify({ publicKey: caKeys.publicKey })).toBe(true);
  });
});

describe("getCrlNumber", () => {
  beforeAll(() => {
    x509.cryptoProvider.set(webcrypto as unknown as Crypto);
  });

  it("should read a CRL number above 32 bits as a number and return null for a CRL without one", async () => {
    const caKeys = await generateCaKeys();
    const signer = buildLocalCaSigner({ ...caKeys, signingAlgorithm: EC_SIGNING_ALGORITHM });
    const thisUpdate = new Date();
    const nextUpdate = new Date(thisUpdate.getTime() + DAY_MS);
    const crlParams = { issuer: CA_DN, thisUpdate, nextUpdate, entries: [] };

    const numberedCrl = await signer.createCrl({
      ...crlParams,
      extensions: [new x509.Extension(id_ce_cRLNumber, false, AsnConvert.serialize(new CRLNumber(10_000_000_000)))]
    });
    const legacyCrl = await signer.createCrl(crlParams);

    expect(getCrlNumber(numberedCrl)).toBe(10_000_000_000);
    expect(getCrlNumber(legacyCrl)).toBeNull();
  });
});

describe("rebuildCaCrl", () => {
  const CA_ID = "ca-1";
  const REVOKED_SERIAL = "0a1b2c";

  beforeAll(() => {
    x509.cryptoProvider.set(webcrypto as unknown as Crypto);
  });

  const PRIMARY = { node: "primary" };

  const buildRebuildDeps = async ({
    storedCrlNumber = 41,
    isSigningBroken = false,
    isLockBusy = false,
    isRedisDown = false,
    conflictingWrites = 0
  } = {}) => {
    const calls: string[] = [];
    const caKeys = await generateCaKeys();
    const signer = buildLocalCaSigner({ ...caKeys, signingAlgorithm: EC_SIGNING_ALGORITHM });
    let currentCrlNumber = storedCrlNumber;
    let conflictsLeft = conflictingWrites;
    const certificateAuthorityCrlDAL = {
      primaryNode: vi.fn(() => PRIMARY),
      findOne: vi.fn(async () => {
        calls.push("readCrl");
        return { id: "crl-1", crlNumber: String(currentCrlNumber) };
      }),
      update: vi.fn(async () => {
        if (conflictsLeft > 0) {
          conflictsLeft -= 1;
          currentCrlNumber += 1;
          return [];
        }
        return [{ id: "crl-1" }];
      })
    };
    const keyStore = {
      acquireLock: vi.fn(async () => {
        if (isLockBusy || isRedisDown) {
          const vote = isLockBusy
            ? new ResourceLockedError("The resource is locked.")
            : new Error("connect ECONNREFUSED");
          throw new ExecutionError("The operation was unable to achieve a quorum during its retry window.", [
            Promise.resolve({
              membershipSize: 1,
              quorumSize: 1,
              votesFor: new Set(),
              votesAgainst: new Map([[{}, vote]])
            } as never)
          ]);
        }
        calls.push("lock");
        return {
          release: vi.fn(async () => {
            calls.push("release");
          })
        };
      })
    };

    const auditLogService = {
      createAuditLog: vi.fn<(dto: TCreateAuditLogDTO) => Promise<void>>(async () => undefined)
    };

    const deps = {
      caId: CA_ID,
      trigger: CaCrlRegenerationTrigger.Scheduled,
      auditLogService,
      keyStore,
      certificateAuthorityCrlDAL,
      certificateAuthorityDAL: {
        findByIdWithAssociatedCa: vi.fn(async () => ({
          id: CA_ID,
          name: "root-ca",
          projectId: "project-1",
          internalCa: { id: "internal-1", dn: CA_DN, keyAlgorithm: CertKeyAlgorithm.ECDSA_P256, crlValidityDays: 30 }
        }))
      },
      certificateAuthoritySecretDAL: { findOne: vi.fn(async () => ({ id: "secret-1", keySource: CertKeySource.Hsm })) },
      caKeySourceService: {
        buildSigner: vi.fn(async () =>
          isSigningBroken
            ? {
                ...signer,
                createCrl: async () => {
                  throw new Error("HSM unavailable");
                }
              }
            : signer
        )
      },
      kmsDataKeyService: { getProjectCertificateKmsKeyId: vi.fn(async () => "kms-1") },
      kmsKeyService: {
        encryptWithKmsKey: vi.fn(async () => async ({ plainText }: { plainText: Buffer }) => ({
          cipherTextBlob: plainText
        })),
        decryptWithKmsKey: vi.fn()
      },
      certificateDAL: {
        find: vi.fn(async () => [
          { serialNumber: REVOKED_SERIAL, status: CertStatus.REVOKED, revokedAt: new Date(), revocationReason: 1 }
        ])
      }
    };

    return {
      deps: deps as unknown as Parameters<typeof rebuildCaCrl>[0],
      calls,
      certificateAuthorityCrlDAL,
      certificateDAL: deps.certificateDAL,
      keyStore,
      auditLogService
    };
  };

  it("should sign a CRL number from the clock and store exactly what it signed", async () => {
    const { deps, certificateAuthorityCrlDAL } = await buildRebuildDeps({ storedCrlNumber: 41 });
    const nowSeconds = Math.floor(Date.now() / 1000);

    const result = await rebuildCaCrl(deps);

    const [filter, stored] = certificateAuthorityCrlDAL.update.mock.calls[0] as unknown as [
      { id: string; crlNumber: string },
      { encryptedCrl: Buffer; thisUpdate: Date; nextUpdate: Date; crlNumber: number }
    ];
    const signed = new x509.X509Crl(new Uint8Array(stored.encryptedCrl));

    expect(filter).toEqual({ id: "crl-1", crlNumber: "41" });
    expect(result.crlNumber).toBeGreaterThanOrEqual(nowSeconds);
    expect(stored.crlNumber).toBe(result.crlNumber);
    expect(getCrlNumber(signed)).toBe(result.crlNumber);
    expect(getCrlNumber(new x509.X509Crl(result.crl))).toBe(result.crlNumber);
    expect(Math.floor(stored.nextUpdate.getTime() / 1000)).toBe((signed.nextUpdate as Date).getTime() / 1000);
    expect(stored.nextUpdate.getTime() - stored.thisUpdate.getTime()).toBeGreaterThan(29 * DAY_MS);
    expect(signed.entries.map((entry) => entry.serialNumber)).toEqual([REVOKED_SERIAL]);
  });

  it("should list a serial once, with its earliest revocation, when a deleted certificate and its re-import are both revoked", async () => {
    const { deps, certificateDAL, certificateAuthorityCrlDAL } = await buildRebuildDeps({ storedCrlNumber: 41 });
    const firstRevokedAt = new Date("2026-10-01T00:00:00.000Z");
    certificateDAL.find.mockResolvedValue([
      {
        serialNumber: `00${REVOKED_SERIAL}`,
        status: CertStatus.REVOKED,
        revokedAt: firstRevokedAt,
        revocationReason: 1
      },
      {
        serialNumber: REVOKED_SERIAL,
        status: CertStatus.REVOKED,
        revokedAt: new Date("2026-11-01T00:00:00.000Z"),
        revocationReason: 4
      }
    ]);

    await rebuildCaCrl(deps);

    const [, stored] = certificateAuthorityCrlDAL.update.mock.calls[0] as unknown as [
      unknown,
      { encryptedCrl: Buffer }
    ];
    const signed = new x509.X509Crl(new Uint8Array(stored.encryptedCrl));
    expect(signed.entries).toHaveLength(1);
    expect(signed.entries[0].revocationDate.getTime()).toBe(firstRevokedAt.getTime());
  });

  it("should still increase the CRL number when the stored one is ahead of the clock", async () => {
    const { deps } = await buildRebuildDeps({ storedCrlNumber: 9_999_999_999 });

    const result = await rebuildCaCrl(deps);

    expect(result.crlNumber).toBe(10_000_000_000);
  });

  it("should audit the regeneration as the platform when no actor is given", async () => {
    const { deps, auditLogService } = await buildRebuildDeps();

    const result = await rebuildCaCrl(deps);

    expect(auditLogService.createAuditLog.mock.calls[0][0]).toMatchObject({
      projectId: "project-1",
      actor: { type: ActorType.PLATFORM, metadata: {} },
      event: {
        type: EventType.REGENERATE_CA_CRL,
        metadata: { caId: CA_ID, crlNumber: result.crlNumber, trigger: CaCrlRegenerationTrigger.Scheduled }
      }
    });
  });

  it("should audit the regeneration as the requesting actor when one is given", async () => {
    const { deps, auditLogService } = await buildRebuildDeps();
    const auditLogInfo = {
      ipAddress: "127.0.0.1",
      userAgent: "vitest",
      actor: { type: ActorType.USER as const, metadata: { userId: "user-1", username: "john.smith", email: "" } }
    };

    await rebuildCaCrl({ ...deps, trigger: CaCrlRegenerationTrigger.Manual, auditLogInfo });

    expect(auditLogService.createAuditLog.mock.calls[0][0]).toMatchObject({
      actor: auditLogInfo.actor,
      event: { metadata: { trigger: CaCrlRegenerationTrigger.Manual } }
    });
  });

  it("should keep the stored CRL when the audit log cannot be written", async () => {
    const { deps, certificateAuthorityCrlDAL, auditLogService } = await buildRebuildDeps();
    auditLogService.createAuditLog.mockRejectedValueOnce(new Error("audit log store unavailable"));

    const result = await rebuildCaCrl(deps);

    expect(certificateAuthorityCrlDAL.update).toHaveBeenCalledTimes(1);
    expect(getCrlNumber(new x509.X509Crl(result.crl))).toBe(result.crlNumber);
  });

  it("should read the stored CRL number only while holding the CA's lock", async () => {
    const { deps, calls, keyStore } = await buildRebuildDeps();

    await rebuildCaCrl(deps);

    expect((keyStore.acquireLock.mock.calls[0] as unknown[])[0]).toEqual([KeyStorePrefixes.CaCrlRebuildLock(CA_ID)]);
    expect(calls).toEqual(["lock", "readCrl", "release"]);
  });

  it("should release the lock and store nothing when signing fails", async () => {
    const { deps, calls, certificateAuthorityCrlDAL } = await buildRebuildDeps({ isSigningBroken: true });

    await expect(rebuildCaCrl(deps)).rejects.toThrow();

    expect(certificateAuthorityCrlDAL.update).not.toHaveBeenCalled();
    expect(calls[calls.length - 1]).toBe("release");
  });

  it("should read the revoked certificates from the primary", async () => {
    const { deps, certificateDAL } = await buildRebuildDeps();

    await rebuildCaCrl(deps);

    expect(certificateDAL.find).toHaveBeenCalledWith(
      { caId: CA_ID, status: CertStatus.REVOKED },
      { tx: PRIMARY, sort: [["revokedAt", "asc"]] }
    );
  });

  it("should refuse instead of overwriting a CRL another writer stored meanwhile", async () => {
    const { deps, calls, certificateAuthorityCrlDAL } = await buildRebuildDeps({ conflictingWrites: 1 });

    await expect(rebuildCaCrl(deps)).rejects.toBeInstanceOf(BadRequestError);
    expect(certificateAuthorityCrlDAL.update).toHaveBeenCalledTimes(1);
    expect(calls[calls.length - 1]).toBe("release");
  });

  it("should answer with a readable error when the CA's lock cannot be taken", async () => {
    const { deps, certificateAuthorityCrlDAL } = await buildRebuildDeps({ isLockBusy: true });

    await expect(rebuildCaCrl(deps)).rejects.toThrow("Another CRL update for this CA is still in progress.");
    expect(certificateAuthorityCrlDAL.findOne).not.toHaveBeenCalled();
  });

  it("should not report a lock store failure as another update in progress", async () => {
    const { deps } = await buildRebuildDeps({ isRedisDown: true });

    await expect(rebuildCaCrl(deps)).rejects.toThrow("a required service is unavailable");
  });

  it("should report a readable reason instead of throwing when a rebuild after a CA change fails", async () => {
    const { deps, certificateAuthorityCrlDAL, auditLogService } = await buildRebuildDeps({ isSigningBroken: true });

    const result = await rebuildCaCrlAfterChange(deps);

    expect(result.isRegenerated).toBe(false);
    expect(!result.isRegenerated && result.reason).toContain("once the CA key is reachable");
    expect(certificateAuthorityCrlDAL.update).not.toHaveBeenCalled();
    expect(auditLogService.createAuditLog).not.toHaveBeenCalled();
  });

  it("should give a busy lock a different reason than a signing failure, since the hourly job catches it up", async () => {
    const { deps: lockBusyDeps } = await buildRebuildDeps({ isLockBusy: true });
    const { deps: signingBrokenDeps } = await buildRebuildDeps({ isSigningBroken: true });

    const lockBusyResult = await rebuildCaCrlAfterChange(lockBusyDeps);
    const signingBrokenResult = await rebuildCaCrlAfterChange(signingBrokenDeps);

    expect(lockBusyResult.isRegenerated).toBe(false);
    expect(signingBrokenResult.isRegenerated).toBe(false);
    expect(lockBusyResult).not.toEqual(signingBrokenResult);
    expect(!lockBusyResult.isRegenerated && lockBusyResult.reason).toContain(
      "The CRL will be regenerated automatically"
    );
  });

  it("should report a conflicting CRL write as an update in progress", async () => {
    const { deps } = await buildRebuildDeps({ conflictingWrites: 1 });

    const result = await rebuildCaCrlAfterChange(deps);

    expect(!result.isRegenerated && result.reason).toContain("Another CRL update for this CA is in progress");
  });

  it("should pass a readable error through as the reason", async () => {
    const { deps } = await buildRebuildDeps({ isRedisDown: true });

    const result = await rebuildCaCrlAfterChange(deps);

    expect(!result.isRegenerated && result.reason).toContain("a required service is unavailable");
  });
});

describe("buildIssuedCertificateChain", () => {
  const SIGNING_ALGORITHM = { name: "ECDSA", hash: "SHA-256" };
  const PROJECT_ID = "project-1";
  const CA_ID = "ca-1";

  const generateKeys = () =>
    crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
      "sign",
      "verify"
    ]) as Promise<CryptoKeyPair>;

  const notBefore = new Date(Date.now() - 60 * 1000);
  const notAfter = new Date(Date.now() + 24 * 60 * 60 * 1000);

  const createCaCert = async ({
    subject,
    issuer,
    publicKey,
    signingKey
  }: {
    subject: string;
    issuer: string;
    publicKey: CryptoKey;
    signingKey: CryptoKey;
  }) =>
    (
      await x509.X509CertificateGenerator.create({
        serialNumber: "01",
        subject,
        issuer,
        notBefore,
        notAfter,
        publicKey,
        signingKey,
        signingAlgorithm: SIGNING_ALGORITHM,
        extensions: [new x509.BasicConstraintsExtension(true, undefined, true)]
      })
    ).toString("pem");

  let infisicalRoot: string;
  let intermediate: string;
  let legacyRoot: string;
  let legacyIntermediate: string;
  let crossSignedRoot: string;
  let crossSignedIntermediate: string;
  let crossSignedOtherKey: string;

  beforeAll(async () => {
    const rootKeys = await generateKeys();
    const intermediateKeys = await generateKeys();
    const legacyRootKeys = await generateKeys();
    const legacyIntermediateKeys = await generateKeys();
    const otherKeys = await generateKeys();

    infisicalRoot = await createCaCert({
      subject: "CN=Corp Root CA",
      issuer: "CN=Corp Root CA",
      publicKey: rootKeys.publicKey,
      signingKey: rootKeys.privateKey
    });
    intermediate = await createCaCert({
      subject: "CN=Corp Issuing CA",
      issuer: "CN=Corp Root CA",
      publicKey: intermediateKeys.publicKey,
      signingKey: rootKeys.privateKey
    });
    legacyRoot = await createCaCert({
      subject: "CN=Legacy Root CA G2",
      issuer: "CN=Legacy Root CA G2",
      publicKey: legacyRootKeys.publicKey,
      signingKey: legacyRootKeys.privateKey
    });
    legacyIntermediate = await createCaCert({
      subject: "CN=Legacy Issuing CA",
      issuer: "CN=Legacy Root CA G2",
      publicKey: legacyIntermediateKeys.publicKey,
      signingKey: legacyRootKeys.privateKey
    });
    crossSignedRoot = await createCaCert({
      subject: "CN=Corp Root CA",
      issuer: "CN=Legacy Issuing CA",
      publicKey: rootKeys.publicKey,
      signingKey: legacyIntermediateKeys.privateKey
    });
    crossSignedIntermediate = await createCaCert({
      subject: "CN=Corp Issuing CA",
      issuer: "CN=Legacy Root CA G2",
      publicKey: intermediateKeys.publicKey,
      signingKey: legacyRootKeys.privateKey
    });
    crossSignedOtherKey = await createCaCert({
      subject: "CN=Corp Root CA",
      issuer: "CN=Legacy Root CA G2",
      publicKey: otherKeys.publicKey,
      signingKey: legacyRootKeys.privateKey
    });
  });

  const toCrossSignedRow = (caId: string, certificate: string, certificateChain: string) =>
    ({
      id: `${caId}-cross-signed`,
      caId,
      encryptedCertificate: Buffer.from(certificate),
      encryptedCertificateChain: Buffer.from(certificateChain),
      issuer: new x509.X509Certificate(certificate).issuer,
      serialNumber: "01",
      notBefore,
      notAfter,
      createdAt: notBefore,
      updatedAt: notBefore
    }) as TCertificateAuthorityCrossSignedCerts;

  const buildChain = async ({
    caCert,
    caCertChain,
    crossSignedCerts
  }: {
    caCert: string;
    caCertChain: string;
    crossSignedCerts: TCertificateAuthorityCrossSignedCerts[];
  }) => {
    const findValidInCaHierarchy = vi.fn().mockResolvedValue(crossSignedCerts);
    const decryptWithKmsKey = vi
      .fn()
      .mockResolvedValue(async ({ cipherTextBlob }: { cipherTextBlob: Buffer }) => Buffer.from(cipherTextBlob));

    const chain = await buildIssuedCertificateChain({
      caId: CA_ID,
      caCert,
      caCertChain,
      projectId: PROJECT_ID,
      certificateAuthorityCrossSignedCertDAL: { findValidInCaHierarchy },
      kmsDataKeyService: { getProjectCertificateKmsKeyId: vi.fn().mockResolvedValue("kms-key") } as never,
      kmsKeyService: { decryptWithKmsKey } as never
    });

    return { chain, findValidInCaHierarchy, decryptWithKmsKey };
  };

  const subjectsOf = (chain: string) =>
    chain
      .split(/(?<=-----END CERTIFICATE-----)\s*/)
      .filter(Boolean)
      .map((pem) => {
        const cert = new x509.X509Certificate(pem);
        return `${cert.subject} <- ${cert.issuer}`;
      });

  it("returns the default chain without decrypting when no cross-signed certificate exists", async () => {
    const intermediateResult = await buildChain({
      caCert: intermediate,
      caCertChain: infisicalRoot,
      crossSignedCerts: []
    });
    const rootResult = await buildChain({ caCert: infisicalRoot, caCertChain: "", crossSignedCerts: [] });

    expect(intermediateResult.chain).toBe(`${intermediate}\n${infisicalRoot}`.trim());
    expect(rootResult.chain).toBe(infisicalRoot.trim());
    expect(intermediateResult.findValidInCaHierarchy).toHaveBeenCalledWith(CA_ID, expect.any(Array));
    expect(intermediateResult.decryptWithKmsKey).not.toHaveBeenCalled();
  });

  it("replaces a cross-signed intermediate and drops everything Infisical issued above it", async () => {
    const { chain } = await buildChain({
      caCert: intermediate,
      caCertChain: infisicalRoot,
      crossSignedCerts: [toCrossSignedRow("intermediate-ca", crossSignedIntermediate, legacyRoot)]
    });

    expect(subjectsOf(chain)).toEqual([
      "CN=Corp Issuing CA <- CN=Legacy Root CA G2",
      "CN=Legacy Root CA G2 <- CN=Legacy Root CA G2"
    ]);
  });

  it("uses the copy nearest the issuing CA when several CAs in the chain have one", async () => {
    const { chain } = await buildChain({
      caCert: intermediate,
      caCertChain: infisicalRoot,
      crossSignedCerts: [
        toCrossSignedRow("root-ca", crossSignedRoot, `${legacyIntermediate}\n${legacyRoot}`),
        toCrossSignedRow("intermediate-ca", crossSignedIntermediate, legacyRoot)
      ]
    });

    expect(subjectsOf(chain)).toEqual([
      "CN=Corp Issuing CA <- CN=Legacy Root CA G2",
      "CN=Legacy Root CA G2 <- CN=Legacy Root CA G2"
    ]);
  });

  it("ignores a copy with the same subject but a different key", async () => {
    const { chain } = await buildChain({
      caCert: intermediate,
      caCertChain: infisicalRoot,
      crossSignedCerts: [toCrossSignedRow("other-ca", crossSignedOtherKey, legacyRoot)]
    });

    expect(chain).toBe(`${intermediate}\n${infisicalRoot}`.trim());
  });

  it("ignores copies of CAs outside the issuing chain", async () => {
    const { chain } = await buildChain({
      caCert: infisicalRoot,
      caCertChain: "",
      crossSignedCerts: [toCrossSignedRow("intermediate-ca", crossSignedIntermediate, legacyRoot)]
    });

    expect(chain).toBe(infisicalRoot.trim());
  });
});

describe("getActiveCaCertificate", () => {
  const signingAlgorithm = { name: "ECDSA", hash: "SHA-256" };
  const storedDn = createDistinguishedName({
    commonName: "Example Intermediate CA",
    ou: "IT",
    organization: "Example Organization",
    locality: "Example City",
    province: "Example State",
    country: "DE"
  }).toString();

  let caCert: x509.X509Certificate;
  let caKeys: CryptoKeyPair;

  beforeAll(async () => {
    caKeys = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
      "sign",
      "verify"
    ])) as CryptoKeyPair;
    caCert = await x509.X509CertificateGenerator.create({
      serialNumber: "01",
      subject: "C=DE, ST=Example State, L=Example City, O=Example Organization, OU=IT, CN=Example Intermediate CA",
      issuer: "CN=External Root CA",
      notBefore: new Date(Date.now() - 60 * 1000),
      notAfter: new Date(Date.now() + 24 * 60 * 60 * 1000),
      publicKey: caKeys.publicKey,
      signingKey: caKeys.privateKey,
      signingAlgorithm,
      extensions: [new x509.BasicConstraintsExtension(true, undefined, true)]
    });
  });

  const resolveIssuer = async (activeCaCertId: string | null, caCertRow?: { encryptedCertificate: Buffer }) =>
    (
      await getActiveCaCertificate({
        internalCa: { dn: storedDn, activeCaCertId },
        kmsId: "kms-key",
        certificateAuthorityCertDAL: { findById: vi.fn().mockResolvedValue(caCertRow) },
        kmsKeyService: {
          decryptWithKmsKey: vi
            .fn()
            .mockResolvedValue(({ cipherTextBlob }: { cipherTextBlob: Buffer }) => cipherTextBlob)
        } as never
      })
    )?.subjectName ?? storedDn;

  it("signs the CRL with the CA certificate subject when its RDN order differs from the stored DN", async () => {
    const issuer = await resolveIssuer("ca-cert", { encryptedCertificate: Buffer.from(caCert.rawData) });
    const crl = await x509.X509CrlGenerator.create({
      issuer,
      thisUpdate: new Date(),
      entries: [],
      signingKey: caKeys.privateKey,
      signingAlgorithm
    });

    expect(Buffer.from(crl.issuerName.toArrayBuffer())).toEqual(Buffer.from(caCert.subjectName.toArrayBuffer()));
    expect(Buffer.from(new x509.Name(storedDn).toArrayBuffer())).not.toEqual(
      Buffer.from(caCert.subjectName.toArrayBuffer())
    );
  });

  it("falls back to the stored DN while the CA has no certificate", async () => {
    expect(await resolveIssuer(null)).toBe(storedDn);
  });
});

describe("createSerialNumber", () => {
  beforeAll(() => {
    x509.cryptoProvider.set(webcrypto as unknown as Crypto);
  });

  it.each([0x00, 0x80])(
    "should match the serial encoded in the certificate when the first random byte is %i",
    async (firstByte) => {
      const random = Buffer.alloc(20, 0x3a);
      random[0] = firstByte;
      const randomBytesSpy = vi.spyOn(appCrypto, "randomBytes").mockReturnValueOnce(random as never);

      const serialNumber = createSerialNumber();
      const keys = await generateCaKeys();
      const cert = await x509.X509CertificateGenerator.createSelfSigned({
        serialNumber,
        name: "CN=serial",
        notBefore: new Date(),
        notAfter: new Date(Date.now() + 60_000),
        signingAlgorithm: EC_SIGNING_ALGORITHM,
        keys
      });

      expect(serialNumber).toHaveLength(40);
      expect(cert.serialNumber).toBe(serialNumber);
      randomBytesSpy.mockRestore();
    }
  );
});

describe("getOrderCommonName", () => {
  const san = (type: CertSubjectAlternativeNameType, value: string) => ({ type, value });

  it("orders with the first DNS SAN, else the first IP SAN, when the request has no common name", () => {
    expect(
      getOrderCommonName(undefined, [
        san(CertSubjectAlternativeNameType.IP_ADDRESS, "10.0.0.5"),
        san(CertSubjectAlternativeNameType.DNS_NAME, "app.example.com")
      ])
    ).toBe("app.example.com");
    expect(
      getOrderCommonName(undefined, [
        san(CertSubjectAlternativeNameType.EMAIL, "ops@example.com"),
        san(CertSubjectAlternativeNameType.IP_ADDRESS, "10.0.0.5")
      ])
    ).toBe("10.0.0.5");
  });

  it("never orders with an email or URI SAN", () => {
    expect(
      getOrderCommonName("", [
        san(CertSubjectAlternativeNameType.EMAIL, "ops@example.com"),
        san(CertSubjectAlternativeNameType.URI, "spiffe://example.com/app")
      ])
    ).toBe("");
  });
});
