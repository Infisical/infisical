import { webcrypto } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import {
  CertExtendedKeyUsageType,
  CertKeyAlgorithm,
  CertKeyUsageType,
  CertSignatureAlgorithm,
  CertSubjectAlternativeNameType
} from "../certificate-common/certificate-constants";
import { encodeCustomExtensionValue } from "../certificate-common/certificate-extension-fns";
import { TCertificateRequest } from "../certificate-policy/certificate-policy-types";
import {
  assertCsrRenewalAttributes,
  buildCsrRenewalCertificateRequest,
  buildRenewalAuditChanges,
  buildRenewalCertificateRequest,
  buildRenewalPreview,
  certificateSpanToTtl,
  importKeyPairFromPem,
  isCertificateContentEdit,
  keepCertificateFactsInCsrRenewal,
  resolveRenewalAlgorithms,
  resolveRenewalAltNames,
  resolveRenewalCustomExtensions,
  resolveRenewalKeySource,
  resolveRenewalSubject,
  resolveRenewalUsages,
  validateRenewalEligibility,
  withIssuedRenewalNames
} from "./certificate-renewal-fns";
import { CertificateRenewalKeySource } from "./certificate-v3-types";

vi.mock("@app/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }
}));

const original: TCertificateRequest = {
  commonName: "web.example.com",
  organization: "Example Corp",
  organizationalUnit: "Platform Engineering",
  country: "US",
  state: "California",
  locality: "San Francisco",
  domainComponents: ["example", "com"],
  keyUsages: [CertKeyUsageType.DIGITAL_SIGNATURE, CertKeyUsageType.KEY_ENCIPHERMENT],
  extendedKeyUsages: [CertExtendedKeyUsageType.SERVER_AUTH],
  subjectAlternativeNames: [{ type: CertSubjectAlternativeNameType.DNS_NAME, value: "web.example.com" }],
  validity: { ttl: "30d" },
  keyAlgorithm: "RSA_2048",
  signatureAlgorithm: "RSA-SHA256"
};

describe("resolveRenewalAltNames", () => {
  const issued = "ca-added.example.com";

  it("keeps an empty request list, so an authority's own names are not re-requested", () => {
    expect(resolveRenewalAltNames({ exists: true, altNames: [] }, issued)).toEqual([]);
  });

  it("uses the names the request asked for when it has any", () => {
    const asked = [{ type: CertSubjectAlternativeNameType.DNS_NAME, value: "mine.example.com" }];
    expect(resolveRenewalAltNames({ exists: true, altNames: asked }, issued)).toEqual(asked);
  });

  it("falls back to the certificate only when there is no request behind it", () => {
    expect(resolveRenewalAltNames({ exists: false, altNames: null }, issued)).toEqual([
      { type: CertSubjectAlternativeNameType.DNS_NAME, value: issued }
    ]);
    expect(resolveRenewalAltNames({ exists: false, altNames: null }, null)).toEqual([]);
  });
});

describe("renewal never re-evaluates profile defaults", () => {
  const renewalPreviews = ["certificate-renewal-service.ts", "certificate-renewal-fns.ts"];

  it("keeps applyProfileDefaults and profile.defaults out of the renewal path", () => {
    for (const file of renewalPreviews) {
      const source = readFileSync(join(__dirname, file), "utf8");

      expect(source, `${file} must not apply profile defaults during a renewal`).not.toMatch(
        /applyProfileDefaults|profile\??\.defaults|profileCustomExtensions/
      );
    }
  });
});

describe("resolveRenewalAlgorithms", () => {
  const issued = { keyAlgorithm: "RSA_4096", signatureAlgorithm: "RSA-SHA384" };
  const base = { exists: true, keyAlgorithm: null, signatureAlgorithm: null };

  it("keeps what the request asked for, so a swap by the authority stays visible", () => {
    expect(
      resolveRenewalAlgorithms({ ...base, keyAlgorithm: "RSA_2048", signatureAlgorithm: "RSA-SHA256" }, issued)
    ).toEqual({ keyAlgorithm: CertKeyAlgorithm.RSA_2048, signatureAlgorithm: CertSignatureAlgorithm.RSA_SHA256 });
  });

  it("reads the certificate when the request recorded no algorithm, rather than renewing at the platform default", () => {
    expect(resolveRenewalAlgorithms(base, issued)).toEqual({
      keyAlgorithm: CertKeyAlgorithm.RSA_4096,
      signatureAlgorithm: CertSignatureAlgorithm.RSA_SHA384
    });
  });

  it("falls back per field, so one recorded algorithm does not suppress the other", () => {
    expect(resolveRenewalAlgorithms({ ...base, keyAlgorithm: "RSA_2048" }, issued)).toEqual({
      keyAlgorithm: CertKeyAlgorithm.RSA_2048,
      signatureAlgorithm: CertSignatureAlgorithm.RSA_SHA384
    });
  });

  it("ignores a legacy value that is not an algorithm this platform can request", () => {
    expect(
      resolveRenewalAlgorithms({ ...base, signatureAlgorithm: "RSA_2048" }, { signatureAlgorithm: "RSA_2048" })
    ).toEqual({ keyAlgorithm: undefined, signatureAlgorithm: undefined });
  });
});

describe("resolveRenewalSubject", () => {
  const issuerWritten = {
    subjectOrganization: "Mock Issuer Corp",
    subjectOrganizationalUnit: "Issued By CA",
    subjectCountry: "US",
    subjectState: "CA",
    subjectLocality: "San Francisco",
    subjectDomainComponents: "ca,added"
  };

  const emptyRequest = {
    exists: true,
    organization: null,
    organizationalUnit: null,
    country: null,
    state: null,
    locality: null,
    domainComponents: null
  };

  it("keeps an empty request empty, so an authority's own subject is not re-requested", () => {
    expect(resolveRenewalSubject(emptyRequest, issuerWritten)).toEqual({
      organization: undefined,
      organizationalUnit: undefined,
      country: undefined,
      state: undefined,
      locality: undefined,
      domainComponents: undefined
    });
  });

  it("uses what the request asked for when it asked for anything", () => {
    expect(resolveRenewalSubject({ ...emptyRequest, organization: "Mine Inc", country: "GB" }, issuerWritten)).toEqual({
      organization: "Mine Inc",
      organizationalUnit: undefined,
      country: "GB",
      state: undefined,
      locality: undefined,
      domainComponents: undefined
    });
  });

  it("never mixes the request and the certificate for one renewal", () => {
    const resolved = resolveRenewalSubject({ ...emptyRequest, organization: "Mine Inc" }, issuerWritten);

    expect(resolved.organizationalUnit).toBeUndefined();
    expect(resolved.state).toBeUndefined();
  });

  it("falls back to the certificate only when there is no request behind it", () => {
    expect(resolveRenewalSubject({ ...emptyRequest, exists: false }, issuerWritten)).toEqual({
      organization: "Mock Issuer Corp",
      organizationalUnit: "Issued By CA",
      country: "US",
      state: "CA",
      locality: "San Francisco",
      domainComponents: ["ca", "added"]
    });
  });

  it("returns nothing when neither the request nor the certificate carries a subject", () => {
    expect(resolveRenewalSubject({ ...emptyRequest, exists: false }, {})).toEqual({
      organization: undefined,
      organizationalUnit: undefined,
      country: undefined,
      state: undefined,
      locality: undefined,
      domainComponents: undefined
    });
  });
});

describe("resolveRenewalCustomExtensions", () => {
  const CUSTOM_OID = "1.3.6.1.4.1.99001.1";
  const SCT_OID = "1.3.6.1.4.1.11129.2.4.2";
  const asked = { oid: CUSTOM_OID, value: encodeCustomExtensionValue(CUSTOM_OID, "mine"), critical: false };

  it("keeps what the request asked for even when the authority dropped it", () => {
    expect(
      resolveRenewalCustomExtensions({ exists: true, customExtensions: [asked] }, { customExtensions: null })
    ).toEqual([{ oid: CUSTOM_OID, value: "mine", critical: false }]);
  });

  it("asks for nothing when the request asked for nothing, whatever the authority stamped on", () => {
    expect(
      resolveRenewalCustomExtensions(
        { exists: true, customExtensions: null },
        { customExtensions: [{ oid: SCT_OID, value: "BAIAQg==", critical: false, issuerAdded: true }] }
      )
    ).toEqual([]);
  });

  it("omits an unreadable value rather than blocking the renewal, whichever side it came from", () => {
    const unreadable = [{ oid: CUSTOM_OID, value: "BQA=", critical: false }];

    expect(resolveRenewalCustomExtensions({ exists: true, customExtensions: unreadable }, {})).toEqual([]);
    expect(
      resolveRenewalCustomExtensions({ exists: false, customExtensions: null }, { customExtensions: unreadable })
    ).toEqual([]);
  });

  it("reads the certificate back when there is no request behind it, for imports and discovery", () => {
    expect(
      resolveRenewalCustomExtensions({ exists: false, customExtensions: null }, { customExtensions: [asked] })
    ).toEqual([{ oid: CUSTOM_OID, value: "mine", critical: false }]);
  });

  it("still drops an issuer-generated oid when falling back to the certificate", () => {
    expect(
      resolveRenewalCustomExtensions(
        { exists: false, customExtensions: null },
        { customExtensions: [{ oid: SCT_OID, value: "BAIAQg==", critical: false }] }
      )
    ).toEqual([]);
  });
});

describe("resolveRenewalUsages", () => {
  const issued = { keyUsages: ["digitalSignature", "keyEncipherment"], extendedKeyUsages: ["serverAuth"] };

  it("keeps the usages the request asked for, not the ones the authority issued", () => {
    expect(
      resolveRenewalUsages(
        { exists: true, keyUsages: ["digital_signature"], extendedKeyUsages: ["client_auth"] },
        issued
      )
    ).toEqual({
      keyUsages: [CertKeyUsageType.DIGITAL_SIGNATURE],
      extendedKeyUsages: [CertExtendedKeyUsageType.CLIENT_AUTH]
    });
  });

  it("reads the certificate back only when the column is null, which means nothing was ever recorded", () => {
    expect(resolveRenewalUsages({ exists: true, keyUsages: null, extendedKeyUsages: null }, issued)).toEqual({
      keyUsages: [CertKeyUsageType.DIGITAL_SIGNATURE, CertKeyUsageType.KEY_ENCIPHERMENT],
      extendedKeyUsages: [CertExtendedKeyUsageType.SERVER_AUTH]
    });
  });

  it("asks for no usages again when the request recorded none, so the authority chooses as it did before", () => {
    expect(resolveRenewalUsages({ exists: true, keyUsages: [], extendedKeyUsages: [] }, issued)).toEqual({
      keyUsages: [],
      extendedKeyUsages: []
    });
  });

  it("keeps a request's extended usages when it recorded no key usages, resolving the two independently", () => {
    expect(resolveRenewalUsages({ exists: true, keyUsages: null, extendedKeyUsages: ["client_auth"] }, issued)).toEqual(
      {
        keyUsages: [CertKeyUsageType.DIGITAL_SIGNATURE, CertKeyUsageType.KEY_ENCIPHERMENT],
        extendedKeyUsages: [CertExtendedKeyUsageType.CLIENT_AUTH]
      }
    );
  });

  it("keeps a request's key usages when it recorded no extended ones, resolving the two independently", () => {
    expect(
      resolveRenewalUsages({ exists: true, keyUsages: ["digital_signature"], extendedKeyUsages: null }, issued)
    ).toEqual({
      keyUsages: [CertKeyUsageType.DIGITAL_SIGNATURE],
      extendedKeyUsages: [CertExtendedKeyUsageType.SERVER_AUTH]
    });
  });

  it("falls back to the certificate only when there is no request behind it", () => {
    expect(resolveRenewalUsages({ exists: false, keyUsages: null, extendedKeyUsages: null }, issued)).toEqual({
      keyUsages: [CertKeyUsageType.DIGITAL_SIGNATURE, CertKeyUsageType.KEY_ENCIPHERMENT],
      extendedKeyUsages: [CertExtendedKeyUsageType.SERVER_AUTH]
    });
  });
});

describe("resolveRenewalKeySource", () => {
  it("defaults to a new key pair", () => {
    expect(resolveRenewalKeySource({})).toBe(CertificateRenewalKeySource.New);
  });

  it("resolves each source", () => {
    expect(resolveRenewalKeySource({ renewalKeySource: CertificateRenewalKeySource.Reuse })).toBe(
      CertificateRenewalKeySource.Reuse
    );
    expect(resolveRenewalKeySource({ renewalKeySource: CertificateRenewalKeySource.Csr, csr: "csr" })).toBe(
      CertificateRenewalKeySource.Csr
    );
  });

  it("rejects a CSR alongside any other key source, and a csr source without one", () => {
    expect(() => resolveRenewalKeySource({ renewalKeySource: CertificateRenewalKeySource.Csr })).toThrow(
      /signing request is required/
    );
    expect(() => resolveRenewalKeySource({ renewalKeySource: CertificateRenewalKeySource.Reuse, csr: "csr" })).toThrow(
      /only be supplied with renewalKeySource 'csr'/
    );
    expect(() => resolveRenewalKeySource({ csr: "csr" })).toThrow(/only be supplied with renewalKeySource 'csr'/);
  });
});

describe("assertCsrRenewalAttributes", () => {
  it("allows validity and basic constraints", () => {
    expect(() => assertCsrRenewalAttributes({ ttl: "30d", basicConstraints: { isCA: false } })).not.toThrow();
  });

  it("allows custom extensions, which a CSR never supplies on its own", () => {
    expect(() =>
      assertCsrRenewalAttributes({ customExtensions: [{ oid: "1.3.6.1.4.1.99001.1", value: "ops-prod" }] })
    ).not.toThrow();
  });

  it("rejects anything the CSR already carries, naming the fields", () => {
    expect(() => assertCsrRenewalAttributes({ commonName: "other.example.com", ttl: "30d" })).toThrow(/common name/);
    expect(() =>
      assertCsrRenewalAttributes({ altNames: [{ type: CertSubjectAlternativeNameType.DNS_NAME, value: "a.com" }] })
    ).toThrow(/subject alternative names/);
  });

  it("ignores keys that are present but undefined", () => {
    expect(() => assertCsrRenewalAttributes({ commonName: undefined, ttl: "30d" })).not.toThrow();
  });
});

describe("buildRenewalCertificateRequest", () => {
  it("returns the certificate unchanged when nothing was supplied", () => {
    expect(buildRenewalCertificateRequest({ original })).toEqual(original);
    expect(buildRenewalCertificateRequest({ original, attributes: {} })).toEqual(original);
  });

  it("applies only the fields the caller supplied", () => {
    const result = buildRenewalCertificateRequest({
      original,
      attributes: { commonName: "api.example.com", ttl: "90d" }
    });

    expect(result.commonName).toBe("api.example.com");
    expect(result.validity).toEqual({ ttl: "90d" });
    expect(result.organization).toBe("Example Corp");
    expect(result.locality).toBe("San Francisco");
    expect(result.keyUsages).toEqual(original.keyUsages);
    expect(result.subjectAlternativeNames).toEqual(original.subjectAlternativeNames);
  });

  it("clears a field when it is explicitly set to null", () => {
    const result = buildRenewalCertificateRequest({
      original,
      attributes: { organizationalUnit: null, domainComponents: null }
    });

    expect(result.organizationalUnit).toBeUndefined();
    expect(result.domainComponents).toBeUndefined();
    expect(result.organization).toBe("Example Corp");
  });

  it("replaces list-valued fields wholesale rather than merging them", () => {
    const result = buildRenewalCertificateRequest({
      original,
      attributes: {
        altNames: [{ type: CertSubjectAlternativeNameType.IP_ADDRESS, value: "10.0.0.1" }],
        keyUsages: [CertKeyUsageType.DIGITAL_SIGNATURE]
      }
    });

    expect(result.subjectAlternativeNames).toEqual([
      { type: CertSubjectAlternativeNameType.IP_ADDRESS, value: "10.0.0.1" }
    ]);
    expect(result.keyUsages).toEqual([CertKeyUsageType.DIGITAL_SIGNATURE]);
    expect(result.extendedKeyUsages).toEqual(original.extendedKeyUsages);
  });

  it("accepts an empty SAN list as a real instruction to remove them", () => {
    const result = buildRenewalCertificateRequest({ original, attributes: { altNames: [] } });
    expect(result.subjectAlternativeNames).toEqual([]);
  });

  it("carries the algorithms so callers never have to fall back to the certificate's own", () => {
    const result = buildRenewalCertificateRequest({
      original,
      attributes: { keyAlgorithm: CertKeyAlgorithm.ECDSA_P256 }
    });

    expect(result.keyAlgorithm).toBe(CertKeyAlgorithm.ECDSA_P256);
    expect(result.signatureAlgorithm).toBe("RSA-SHA256");
  });
});

describe("certificateSpanToTtl", () => {
  it("expresses the span in the largest whole unit that fits", () => {
    const base = new Date("2026-01-01T00:00:00Z");
    const plus = (ms: number) => new Date(base.getTime() + ms);

    expect(certificateSpanToTtl(base, plus(30 * 24 * 60 * 60 * 1000))).toBe("30d");
    expect(certificateSpanToTtl(base, plus(5 * 60 * 60 * 1000))).toBe("5h");
    expect(certificateSpanToTtl(base, plus(90 * 1000))).toBe("1m");
    expect(certificateSpanToTtl(base, plus(30 * 1000))).toBe("30s");
  });
});

describe("importKeyPairFromPem", () => {
  const generatePkcs8Pem = async (algorithm: RsaHashedKeyGenParams | EcKeyGenParams) => {
    const pair = (await webcrypto.subtle.generateKey(algorithm, true, ["sign", "verify"])) as CryptoKeyPair;
    const pkcs8 = Buffer.from(await webcrypto.subtle.exportKey("pkcs8", pair.privateKey));
    return {
      pem: `-----BEGIN PRIVATE KEY-----\n${pkcs8.toString("base64").replace(/(.{64})/g, "$1\n")}\n-----END PRIVATE KEY-----\n`,
      spki: Buffer.from(await webcrypto.subtle.exportKey("spki", pair.publicKey)).toString("base64")
    };
  };

  it("derives the matching public key from a stored RSA private key", async () => {
    const { pem, spki } = await generatePkcs8Pem({
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256"
    });

    const keyPair = await importKeyPairFromPem({
      privateKeyPem: pem,
      keyAlgorithm: CertKeyAlgorithm.RSA_2048
    });

    const exported = Buffer.from(await webcrypto.subtle.exportKey("spki", keyPair.publicKey)).toString("base64");
    expect(exported).toBe(spki);
  });

  it("derives the matching public key from a stored EC private key", async () => {
    const { pem, spki } = await generatePkcs8Pem({ name: "ECDSA", namedCurve: "P-256" });

    const keyPair = await importKeyPairFromPem({
      privateKeyPem: pem,
      keyAlgorithm: CertKeyAlgorithm.ECDSA_P256
    });

    const exported = Buffer.from(await webcrypto.subtle.exportKey("spki", keyPair.publicKey)).toString("base64");
    expect(exported).toBe(spki);
  });

  it("rejects an unreadable key with a message that names the alternative", async () => {
    await expect(
      importKeyPairFromPem({ privateKeyPem: "not-a-key", keyAlgorithm: CertKeyAlgorithm.RSA_2048 })
    ).rejects.toThrow("Renew with a new key pair");
  });
});

const CSR_PEM = `-----BEGIN CERTIFICATE REQUEST-----
MIICyjCCAbICAQAwQzEdMBsGA1UEAwwUZnJvbS1jc3IuZXhhbXBsZS5jb20xFTAT
BgNVBAoMDEV4YW1wbGUgQ29ycDELMAkGA1UEBhMCVVMwggEiMA0GCSqGSIb3DQEB
AQUAA4IBDwAwggEKAoIBAQDK2rfCBjscc47ffKzImc4cs8ARSAoVdxxhUwRIPRKa
oWazByeQVSCDPj8L7C1WvGaNpre29G7nIe9+T1gvR2x00PJ62TE7fKNcLvEl4+zV
W2wZ4/P/SV5/t7yAlnd+oYvc8NQ7I5648/elzb9LXPzSY7MwHJjNKVZmqzUG/S6J
6bPa20i/WB4A5kLtiNWN5UZRZMG4tWknqpPoGflM5UC/vHdcIXwOEaB8BOEGqhKs
pfqclrq5eIXqN9fUmVTSLIDj5aIRS90fz9MLt9aIEZy+ixEC68KWkkmAtqoVqNZZ
CM17KYqHlbSdNh2sxNCxlqtCN4fQOsvKW4LpckaxjJIdAgMBAAGgQjBABgkqhkiG
9w0BCQ4xMzAxMC8GA1UdEQQoMCaCEWNzci1hLmV4YW1wbGUuY29tghFjc3ItYi5l
eGFtcGxlLmNvbTANBgkqhkiG9w0BAQsFAAOCAQEAYImLw0nLLorTvLwwmc5pTwq/
fLEbNmU/UGU5yirTE6ZvZ4m7Ux5yoLLlEGj8FkhSRbIa/yNlX8O/fE62Bv0spQ1j
MdNVsXe6Nk5bDh3IbxUrDFw7LzGMkkE3mbskHWoQDKHY7RLgGkrPxDZuEb6sUOv0
hIi0sn3rB6UncFoh09lzp2P7PMOuRT3WAZV2e3Sp0Iniiz8GUtGMdu98saC+or6Y
nK6dxfdkgRRPX+0Z/Su41uX6QBh1tbHdHY7mL0ZuqlD6cUQ8L/vHNzRJVY7hxhI2
r5EYNQvwLPvpPtwb6/5hKykcW6t2IDZNu8d5cg2hXI74eBjZCo8M+W+E/SDi8A==
-----END CERTIFICATE REQUEST-----`;

describe("buildRenewalAuditChanges", () => {
  const unchangedRequest: TCertificateRequest = {
    commonName: "web.example.com",
    organization: "Example Corp",
    country: "US",
    subjectAlternativeNames: [{ type: CertSubjectAlternativeNameType.DNS_NAME, value: "web.example.com" }],
    keyUsages: [CertKeyUsageType.DIGITAL_SIGNATURE],
    extendedKeyUsages: [CertExtendedKeyUsageType.SERVER_AUTH],
    signatureAlgorithm: CertSignatureAlgorithm.RSA_SHA256,
    keyAlgorithm: CertKeyAlgorithm.RSA_2048,
    validity: { ttl: "30d" }
  };

  it("records nothing when the renewal replays the request unchanged", () => {
    expect(buildRenewalAuditChanges(unchangedRequest, unchangedRequest)).toEqual([]);
  });

  it("records nothing when the authority rewrote the certificate but the caller edited nothing", () => {
    const replayed = { ...unchangedRequest };

    expect(buildRenewalAuditChanges(replayed, { ...replayed })).toEqual([]);
  });

  it("records a custom extension change with the readable values, not their DER", () => {
    const withExtensionRequest: TCertificateRequest = {
      ...unchangedRequest,
      customExtensions: [{ oid: "1.3.6.1.4.1.99001.1", value: "before" }]
    };

    const changes = buildRenewalAuditChanges(withExtensionRequest, {
      ...unchangedRequest,
      customExtensions: [{ oid: "1.3.6.1.4.1.99001.1", value: "after" }]
    });

    expect(changes).toEqual([
      { field: "customExtensions", from: "1.3.6.1.4.1.99001.1=before", to: "1.3.6.1.4.1.99001.1=after" }
    ]);
  });

  it("records nothing when the custom extensions are unchanged", () => {
    const withExtensionRequest: TCertificateRequest = {
      ...unchangedRequest,
      customExtensions: [{ oid: "1.3.6.1.4.1.99001.1", value: "same" }]
    };

    expect(
      buildRenewalAuditChanges(withExtensionRequest, {
        ...unchangedRequest,
        customExtensions: [{ oid: "1.3.6.1.4.1.99001.1", value: "same" }]
      })
    ).toEqual([]);
  });

  it("does not report a change when stored legacy usage names resolve to the same usages", () => {
    expect(
      buildRenewalAuditChanges(unchangedRequest, {
        ...unchangedRequest,
        keyUsages: [CertKeyUsageType.DIGITAL_SIGNATURE]
      })
    ).toEqual([]);
  });

  it("records before and after for each changed attribute", () => {
    expect(
      buildRenewalAuditChanges(unchangedRequest, {
        ...unchangedRequest,
        commonName: "api.example.com",
        subjectAlternativeNames: [{ type: CertSubjectAlternativeNameType.DNS_NAME, value: "api.example.com" }],
        validity: { ttl: "90d" }
      })
    ).toEqual([
      { field: "commonName", from: "web.example.com", to: "api.example.com" },
      { field: "altNames", from: "web.example.com", to: "api.example.com" },
      { field: "ttl", from: "30d", to: "90d" }
    ]);
  });

  it("records a cleared field as an empty value", () => {
    expect(buildRenewalAuditChanges(unchangedRequest, { ...unchangedRequest, organization: undefined })).toEqual([
      { field: "organization", from: "Example Corp", to: "" }
    ]);
  });

  it("renders basic constraints and lists readably", () => {
    expect(
      buildRenewalAuditChanges(unchangedRequest, {
        ...unchangedRequest,
        basicConstraints: { isCA: true, pathLength: 2 },
        keyUsages: [CertKeyUsageType.DIGITAL_SIGNATURE, CertKeyUsageType.KEY_ENCIPHERMENT]
      })
    ).toEqual([
      { field: "keyUsages", from: "digital_signature", to: "digital_signature,key_encipherment" },
      { field: "basicConstraints", from: "isCA=false", to: "isCA=true pathLength=2" }
    ]);
  });

  it("records the subject a CSR renewal rewrites, which never appears in the request attributes", () => {
    const fromCsr = buildCsrRenewalCertificateRequest({ csr: CSR_PEM, attributes: { ttl: "30d" } });

    expect(buildRenewalAuditChanges(unchangedRequest, fromCsr)).toEqual(
      expect.arrayContaining([
        { field: "commonName", from: "web.example.com", to: "from-csr.example.com" },
        { field: "altNames", from: "web.example.com", to: "csr-a.example.com,csr-b.example.com" }
      ])
    );
  });
});

describe("isCertificateContentEdit", () => {
  it("is false for a renewal that supplies nothing", () => {
    expect(isCertificateContentEdit({ keySource: CertificateRenewalKeySource.New })).toBe(false);
    expect(isCertificateContentEdit({ keySource: CertificateRenewalKeySource.New, attributes: {} })).toBe(false);
    expect(isCertificateContentEdit({ keySource: CertificateRenewalKeySource.Reuse, attributes: {} })).toBe(false);
  });

  it("is true when any attribute is supplied, including one that clears a field", () => {
    expect(isCertificateContentEdit({ keySource: CertificateRenewalKeySource.New, attributes: { ttl: "90d" } })).toBe(
      true
    );
    expect(
      isCertificateContentEdit({ keySource: CertificateRenewalKeySource.New, attributes: { organization: null } })
    ).toBe(true);
  });

  it("is true for a CSR renewal, which rewrites the subject from the CSR", () => {
    expect(isCertificateContentEdit({ keySource: CertificateRenewalKeySource.Csr })).toBe(true);
  });
});

describe("buildRenewalPreview", () => {
  const certificate = {
    commonName: "issued.example.com",
    altNames: "issued.example.com",
    subjectOrganization: null,
    subjectOrganizationalUnit: null,
    subjectCountry: null,
    subjectState: null,
    subjectLocality: null,
    subjectDomainComponents: null,
    keyUsages: ["digitalSignature"],
    extendedKeyUsages: ["serverAuth"],
    keyAlgorithm: CertKeyAlgorithm.RSA_2048,
    signatureAlgorithm: CertSignatureAlgorithm.RSA_SHA256,
    customExtensions: []
  };

  const requested = {
    exists: true,
    commonName: "issued.example.com",
    organization: null,
    organizationalUnit: null,
    country: null,
    state: null,
    locality: null,
    domainComponents: null,
    altNames: [{ type: CertSubjectAlternativeNameType.DNS_NAME, value: "issued.example.com" }],
    keyUsages: ["digital_signature"],
    extendedKeyUsages: ["server_auth"],
    keyAlgorithm: CertKeyAlgorithm.RSA_2048,
    signatureAlgorithm: CertSignatureAlgorithm.RSA_SHA256,
    customExtensions: null
  };

  it("reports nothing when the authority issued what was asked for", () => {
    expect(buildRenewalPreview(requested, certificate).issuerModifiedFields).toEqual([]);
  });

  it("reports whether the originating request carried a CSR, which a key reuse without the private key needs", () => {
    expect(buildRenewalPreview(requested, certificate).hasOriginatingCsr).toBe(false);
    expect(
      buildRenewalPreview({ ...requested, csr: "-----BEGIN CERTIFICATE REQUEST-----" }, certificate).hasOriginatingCsr
    ).toBe(true);
  });

  it("does not read a legacy value the form cannot offer as an authority change", () => {
    const legacy = "RSA_2048";
    const { request, issuerModifiedFields } = buildRenewalPreview(
      { ...requested, signatureAlgorithm: legacy },
      { ...certificate, signatureAlgorithm: legacy }
    );

    expect(request.signatureAlgorithm).toBeUndefined();
    expect(issuerModifiedFields.map((entry) => entry.field)).not.toContain("signatureAlgorithm");
  });

  it("does not report a reordering or a stray space as an authority change", () => {
    const reordered = buildRenewalPreview(
      { ...requested, keyUsages: ["key_encipherment", "digital_signature"] },
      { ...certificate, keyUsages: ["digitalSignature", "keyEncipherment"] }
    );
    expect(reordered.issuerModifiedFields.map((entry) => entry.field)).not.toContain("keyUsages");

    const spaced = buildRenewalPreview(requested, { ...certificate, altNames: " issued.example.com " });
    expect(spaced.issuerModifiedFields.map((entry) => entry.field)).not.toContain("altNames");
  });

  it("keeps domain component order significant, since it is part of the distinguished name", () => {
    const { issuerModifiedFields } = buildRenewalPreview(
      { ...requested, domainComponents: "example,com" },
      { ...certificate, subjectDomainComponents: "com,example" }
    );
    expect(issuerModifiedFields.map((entry) => entry.field)).toContain("domainComponents");
  });

  it("reports a usage the authority swapped, in one vocabulary", () => {
    const { issuerModifiedFields } = buildRenewalPreview(
      { ...requested, extendedKeyUsages: ["client_auth"] },
      certificate
    );

    expect(issuerModifiedFields).toContainEqual({
      field: "extendedKeyUsages",
      requested: "client_auth",
      issued: "server_auth"
    });
  });

  it("offers the requested custom extensions with their criticality, not what the authority stamped on", () => {
    const customOid = "1.3.6.1.4.1.99001.1";
    const { request } = buildRenewalPreview(
      {
        ...requested,
        customExtensions: [{ oid: customOid, value: encodeCustomExtensionValue(customOid, "mine"), critical: true }]
      },
      {
        ...certificate,
        customExtensions: [{ oid: "1.3.6.1.4.1.11129.2.4.2", value: "BAIAQg==", critical: false, issuerAdded: true }]
      }
    );

    expect(request.customExtensions).toEqual([{ oid: customOid, value: "mine", critical: true }]);
  });

  it("reports a custom extension the authority stamped on, like any other issuer change", () => {
    const addedOid = "1.3.6.1.4.1.99001.7";
    const { issuerModifiedFields } = buildRenewalPreview(requested, {
      ...certificate,
      customExtensions: [{ oid: addedOid, value: "DAR0ZXN0", critical: false, issuerAdded: true }]
    });

    expect(issuerModifiedFields).toContainEqual({ field: "customExtensions", requested: "", issued: addedOid });
  });

  it("does not report issuer-generated extensions, which no request could ever carry", () => {
    const { issuerModifiedFields } = buildRenewalPreview(requested, {
      ...certificate,
      customExtensions: [{ oid: "1.3.6.1.4.1.11129.2.4.2", value: "BAIAQg==", critical: false, issuerAdded: true }]
    });

    expect(issuerModifiedFields.map((entry) => entry.field)).not.toContain("customExtensions");
  });

  it("does not report custom extensions the authority issued exactly as requested", () => {
    const customOid = "1.3.6.1.4.1.99001.1";
    const extension = { oid: customOid, value: encodeCustomExtensionValue(customOid, "mine"), critical: false };
    const { issuerModifiedFields } = buildRenewalPreview(
      { ...requested, customExtensions: [extension] },
      { ...certificate, customExtensions: [extension] }
    );

    expect(issuerModifiedFields.map((entry) => entry.field)).not.toContain("customExtensions");
  });
});

describe("keepCertificateFactsInCsrRenewal", () => {
  const certificate = {
    signatureAlgorithm: CertSignatureAlgorithm.RSA_SHA256,
    keyUsages: [CertKeyUsageType.DIGITAL_SIGNATURE],
    extendedKeyUsages: [CertExtendedKeyUsageType.SERVER_AUTH],
    basicConstraints: { isCA: true, pathLength: 0 }
  };

  it("fills what the CSR leaves out from the certificate", () => {
    expect(
      keepCertificateFactsInCsrRenewal(
        { commonName: "web.example.com", signatureAlgorithm: CertSignatureAlgorithm.ECDSA_SHA256, keyUsages: [] },
        certificate
      )
    ).toEqual({ commonName: "web.example.com", ...certificate });
  });

  it("keeps the usages and basic constraints a CSR carries", () => {
    const csrRequest: TCertificateRequest = {
      keyUsages: [CertKeyUsageType.KEY_ENCIPHERMENT],
      extendedKeyUsages: [CertExtendedKeyUsageType.CLIENT_AUTH],
      basicConstraints: { isCA: false }
    };

    expect(keepCertificateFactsInCsrRenewal(csrRequest, certificate)).toMatchObject(csrRequest);
  });

  it("always signs with the certificate's algorithm, and with the CSR's only when the certificate has none", () => {
    const csrRequest = { signatureAlgorithm: CertSignatureAlgorithm.ECDSA_SHA256 };

    expect(keepCertificateFactsInCsrRenewal(csrRequest, certificate).signatureAlgorithm).toBe(
      CertSignatureAlgorithm.RSA_SHA256
    );
    expect(keepCertificateFactsInCsrRenewal(csrRequest, { keyUsages: [] }).signatureAlgorithm).toBe(
      CertSignatureAlgorithm.ECDSA_SHA256
    );
  });
});

describe("withIssuedRenewalNames", () => {
  it("keeps the names the certificate was issued with, mapping SAN types stored before the type rename", () => {
    const renewal = withIssuedRenewalNames(
      { commonName: undefined, subjectAlternativeNames: [] } as TCertificateRequest,
      {
        commonName: "app.example.com",
        altNames: [
          { type: "dns" as CertSubjectAlternativeNameType, value: "app.example.com" },
          { type: "ip" as CertSubjectAlternativeNameType, value: "10.0.0.5" },
          { type: CertSubjectAlternativeNameType.EMAIL, value: "ops@example.com" }
        ]
      }
    );

    expect(renewal.commonName).toBe("app.example.com");
    expect(renewal.subjectAlternativeNames).toEqual([
      { type: CertSubjectAlternativeNameType.DNS_NAME, value: "app.example.com" },
      { type: CertSubjectAlternativeNameType.IP_ADDRESS, value: "10.0.0.5" },
      { type: CertSubjectAlternativeNameType.EMAIL, value: "ops@example.com" }
    ]);
  });

  it("keeps the CSR's own common name and SANs when nothing was stored", () => {
    const csrRequest = {
      commonName: "csr.example.com",
      subjectAlternativeNames: [{ type: CertSubjectAlternativeNameType.DNS_NAME, value: "csr.example.com" }]
    } as TCertificateRequest;

    expect(withIssuedRenewalNames(csrRequest, { commonName: "stored.example.com", altNames: null })).toEqual(
      csrRequest
    );
  });
});

describe("validateRenewalEligibility", () => {
  const certificate = {
    id: "cert-1",
    status: "active",
    notBefore: new Date(Date.now() - 24 * 60 * 60 * 1000),
    notAfter: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
    profileId: "profile-1"
  };

  it("tells an internal pending-certificate CA to get its CA certificate", () => {
    const ca = { status: "pending-certificate", internalCa: { id: "internal-1" } } as never;
    expect(validateRenewalEligibility(certificate, ca).errors).toContain(
      "The issuing certificate authority is pending-certificate. Generate its CA certificate (a root CA) or install a signed one (an intermediate CA) before renewing"
    );
  });

  it("tells an external pending-certificate CA to be enabled, since it has no CA certificate to install", () => {
    const ca = { status: "pending-certificate", externalCa: { id: "external-1", type: "aws-pca" } } as never;
    expect(validateRenewalEligibility(certificate, ca).errors).toContain(
      "The issuing certificate authority is pending-certificate. Enable it before renewing"
    );
  });
});
