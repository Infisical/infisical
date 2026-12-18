import { createHash, createHmac, createPrivateKey, generateKeyPairSync, webcrypto } from "node:crypto";

import { AsnConvert } from "@peculiar/asn1-schema";
import { AlgorithmIdentifier, Certificate } from "@peculiar/asn1-x509";
import * as x509 from "@peculiar/x509";
import * as asn1js from "asn1js";
import forge from "node-forge";
import * as pkijs from "pkijs";

import { parsePemCertificateChain } from "@app/lib/certificates/x509-fns";
import { daysToMillisecond } from "@app/lib/dates";
import { BadRequestError } from "@app/lib/errors";
import { toArrayBuffer } from "@app/lib/fn";

import {
  assertCertificateMaterialAvailable,
  assertCertificateNotDeleted,
  assertCertificateNotRevoked,
  assertSignatureAlgorithmsMatch,
  buildCertificateBundle,
  CertificateThumbprintAlgorithm,
  containsCompositeCertificate,
  extractCertificateAlgorithms,
  extractCertificateFields,
  extractExternallyIssuedCertificateFields,
  generatePkcs12FromCertificate,
  getCertificateDisplayName,
  getSerialNumberSpellings,
  linkRenewedCertificate,
  normalizePemText,
  normalizeThumbprint,
  parseCertificateBody,
  Pkcs12KeyEncryption,
  resolveCertificateStatus,
  resolveCurrentCertificateStatus
} from "./certificate-fns";
import {
  CertExtendedKeyUsage,
  CertKeyAlgorithm,
  CertKeyUsage,
  CertSignatureAlgorithm,
  CertStatus
} from "./certificate-types";

describe("normalizeThumbprint", () => {
  const sha1Hex = "a".repeat(40);
  const sha256Hex = "b".repeat(64);

  test("detects SHA-1 thumbprints and formats with colons", () => {
    const { algorithm, fingerprint } = normalizeThumbprint(sha1Hex);
    expect(algorithm).toBe(CertificateThumbprintAlgorithm.SHA1);
    expect(fingerprint).toBe(`${"AA:".repeat(19)}AA`);
  });

  test("detects SHA-256 thumbprints", () => {
    const { algorithm, fingerprint } = normalizeThumbprint(sha256Hex);
    expect(algorithm).toBe(CertificateThumbprintAlgorithm.SHA256);
    expect(fingerprint.replace(/:/g, "")).toBe("B".repeat(64));
  });

  test("ignores colons, whitespace, and casing", () => {
    const colonDelimited = sha1Hex.toUpperCase().match(/.{2}/g)!.join(":");
    const messyInput = `  ${colonDelimited.toLowerCase()}  `;

    const { algorithm, fingerprint } = normalizeThumbprint(messyInput);
    expect(algorithm).toBe(CertificateThumbprintAlgorithm.SHA1);
    expect(fingerprint).toBe(colonDelimited);
  });

  test("throws on invalid digest length", () => {
    expect(() => normalizeThumbprint("abc123")).toThrow(BadRequestError);
  });
});

describe("buildCertificateBundle", () => {
  test("bundles cert + key when no chain is present", () => {
    expect(buildCertificateBundle("CERT", "KEY")).toBe("CERT\nKEY\n");
  });

  test("includes the chain between the leaf and the key when present", () => {
    expect(buildCertificateBundle("CERT", "KEY", "CHAIN")).toBe("CERT\nCHAIN\nKEY\n");
  });
});

describe("parseCertificateBody usages", () => {
  x509.cryptoProvider.set(webcrypto as unknown as Crypto);

  const buildCert = async (extensions: x509.Extension[], name = "CN=probe.example.com") => {
    const keys = await webcrypto.subtle.generateKey(
      {
        name: "RSASSA-PKCS1-v1_5",
        hash: "SHA-256",
        publicExponent: new Uint8Array([1, 0, 1]),
        modulusLength: 2048
      },
      true,
      ["sign", "verify"]
    );

    const cert = await x509.X509CertificateGenerator.createSelfSigned({
      serialNumber: "01",
      name,
      notBefore: new Date("2026-01-01"),
      notAfter: new Date("2027-01-01"),
      keys: keys as CryptoKeyPair,
      signingAlgorithm: { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      extensions
    });

    return Buffer.from(cert.toString("pem"));
  };

  // Must stay in the legacy camelCase form the rest of the codebase reads and writes.
  test("reads key usages and extended key usages off the certificate in legacy form", async () => {
    const pem = await buildCert([
      new x509.BasicConstraintsExtension(true, 1, true),
      new x509.KeyUsagesExtension(
        // eslint-disable-next-line no-bitwise
        x509.KeyUsageFlags.digitalSignature | x509.KeyUsageFlags.keyCertSign | x509.KeyUsageFlags.cRLSign,
        true
      ),
      new x509.ExtendedKeyUsageExtension(["1.3.6.1.5.5.7.3.1"], false)
    ]);

    const parsed = parseCertificateBody(pem);

    expect(parsed.keyUsages).toEqual(["digitalSignature", "keyCertSign", "cRLSign"]);
    expect(parsed.extendedKeyUsages).toEqual(["serverAuth"]);
    expect(parsed.basicConstraints).toEqual({ isCA: true, pathLength: 1 });
  });

  test("omits the usage fields when the certificate carries no usage extensions", async () => {
    const pem = await buildCert([new x509.BasicConstraintsExtension(false)]);

    const fields = extractCertificateFields(pem);

    expect(fields).not.toHaveProperty("keyUsages");
    expect(fields).not.toHaveProperty("extendedKeyUsages");
    expect(fields.isCA).toBe(false);
  });

  // The row's commonName has to match the certificate that was actually signed: on the CSR paths the
  // issued subject comes from a subjectOverride the CSR itself never carried.
  test("reads the common name off the certificate so it wins over the requested one", async () => {
    const pem = await buildCert([new x509.BasicConstraintsExtension(false)], "CN=issued.example.com");

    const fields = extractCertificateFields(pem);

    expect(fields.commonName).toBe("issued.example.com");
    expect({ commonName: "requested.example.com", ...fields }.commonName).toBe("issued.example.com");
  });

  test("omits the common name when the certificate has none, so a NOT NULL column keeps the requested value", async () => {
    const pem = await buildCert([new x509.BasicConstraintsExtension(false)], "");

    const fields = extractCertificateFields(pem);

    expect(fields).not.toHaveProperty("commonName");
    expect({ commonName: "requested.example.com", ...fields }.commonName).toBe("requested.example.com");
  });

  test("omits the common name when the certificate cannot be parsed", () => {
    const fields = extractCertificateFields(Buffer.from("not a certificate"));

    expect(fields).not.toHaveProperty("commonName");
  });

  test("drops extended key usage OIDs it cannot map rather than leaving holes in the array", async () => {
    const pem = await buildCert([
      new x509.ExtendedKeyUsageExtension(["1.3.6.1.5.5.7.3.1", "1.3.6.1.4.1.311.20.2.2", "1.3.6.1.5.5.7.3.17"], false)
    ]);

    const fields = extractCertificateFields(pem);

    expect(fields.extendedKeyUsages).toEqual(["serverAuth", "smartCardLogon"]);
  });
});

describe("extractExternallyIssuedCertificateFields", () => {
  x509.cryptoProvider.set(webcrypto as unknown as Crypto);

  const SCT_LIST_OID = "1.3.6.1.4.1.11129.2.4.2";
  const TEMPLATE_NAME_OID = "1.3.6.1.4.1.311.20.2";

  const buildIssuedCert = async (extensions: x509.Extension[], name = "CN=issued.example.com,O=Issued Corp") => {
    const keys = await webcrypto.subtle.generateKey(
      {
        name: "RSASSA-PKCS1-v1_5",
        hash: "SHA-384",
        publicExponent: new Uint8Array([1, 0, 1]),
        modulusLength: 3072
      },
      true,
      ["sign", "verify"]
    );

    const cert = await x509.X509CertificateGenerator.createSelfSigned({
      serialNumber: "02",
      name,
      notBefore: new Date("2026-01-01"),
      notAfter: new Date("2027-01-01"),
      keys: keys as CryptoKeyPair,
      signingAlgorithm: { name: "RSASSA-PKCS1-v1_5", hash: "SHA-384" },
      extensions
    });

    return cert;
  };

  test("records every extension the certificate carries, flagging the ones the request never asked for", async () => {
    const requestedValue = Buffer.from([0x0c, 0x07, 0x4d, 0x61, 0x63, 0x68, 0x69, 0x6e, 0x65]);
    const issued = await buildIssuedCert([
      new x509.Extension(TEMPLATE_NAME_OID, false, requestedValue),
      new x509.Extension(SCT_LIST_OID, false, Buffer.from([0x04, 0x02, 0x00, 0x42]))
    ]);

    const fields = extractExternallyIssuedCertificateFields(issued, [
      { oid: TEMPLATE_NAME_OID, critical: false, value: requestedValue.toString("base64") }
    ]);

    expect(JSON.parse(fields.customExtensions as string)).toEqual([
      { oid: SCT_LIST_OID, critical: false, value: "BAIAQg==", issuerAdded: true },
      { oid: TEMPLATE_NAME_OID, critical: false, value: requestedValue.toString("base64") }
    ]);
  });

  test("reads the subject, algorithms and subject alternative names the CA actually issued", async () => {
    const issued = await buildIssuedCert([
      new x509.SubjectAlternativeNameExtension([
        { type: "dns", value: "issued.example.com" },
        { type: "dns", value: "added-by-ca.example.com" }
      ])
    ]);

    const fields = extractExternallyIssuedCertificateFields(issued);

    expect(fields.commonName).toBe("issued.example.com");
    expect(fields.subjectOrganization).toBe("Issued Corp");
    expect(fields.altNames).toBe("issued.example.com,added-by-ca.example.com");
    expect(fields.keyAlgorithm).toBe("RSA_3072");
    expect(fields.signatureAlgorithm).toBe("RSA-SHA384");
  });

  // Otherwise each renewal asks for the duplicate again and the list grows until it overruns 4096.
  test("collapses a repeated subject alternative name so renewals cannot accumulate copies", async () => {
    const issued = await buildIssuedCert([
      new x509.SubjectAlternativeNameExtension([
        { type: "dns", value: "issued.example.com" },
        { type: "dns", value: "added.example.com" },
        { type: "dns", value: "issued.example.com" }
      ])
    ]);

    const fields = extractExternallyIssuedCertificateFields(issued);

    expect(fields.altNames).toBe("issued.example.com,added.example.com");
  });

  // The column is text, so a long list from a public CA is recorded in full rather than trimmed to
  // whatever fit. Requests stay bounded at 4096 characters by the policy schema.
  test("records every subject alternative name, past the old column width", async () => {
    const many = Array.from({ length: 200 }, (_, index) => ({
      type: "dns" as const,
      value: `host-${String(index).padStart(3, "0")}.${"padding".repeat(4)}.example.com`
    }));
    const issued = await buildIssuedCert([new x509.SubjectAlternativeNameExtension(many)]);

    const fields = extractExternallyIssuedCertificateFields(issued);

    expect(many.map((san) => san.value).join(",").length).toBeGreaterThan(4096);
    expect(fields.altNames).toBe(many.map((san) => san.value).join(","));
  });

  test("leaves the requested subject alternative names in place when the certificate carries none", async () => {
    const issued = await buildIssuedCert([new x509.BasicConstraintsExtension(false)]);

    const fields = extractExternallyIssuedCertificateFields(issued);

    expect(fields).not.toHaveProperty("altNames");
    expect(fields.altNames ?? "requested.example.com").toBe("requested.example.com");
  });

  test("omits a field the certificate does not carry rather than carrying it as null", async () => {
    const issued = await buildIssuedCert([new x509.BasicConstraintsExtension(false)], "O=No Common Name Corp");

    const fields = extractExternallyIssuedCertificateFields(issued);

    for (const field of ["commonName", "altNames", "keyUsages", "extendedKeyUsages"]) {
      expect(fields).not.toHaveProperty(field);
    }

    expect(fields.commonName ?? "requested.example.com").toBe("requested.example.com");
    expect(fields.keyUsages ?? [CertKeyUsage.KEY_AGREEMENT]).toEqual([CertKeyUsage.KEY_AGREEMENT]);
    expect(fields.extendedKeyUsages ?? [CertExtendedKeyUsage.CLIENT_AUTH]).toEqual([CertExtendedKeyUsage.CLIENT_AUTH]);
  });

  test("always names the algorithms, so a create payload never falls back to the requested ones", async () => {
    const issued = await buildIssuedCert([new x509.BasicConstraintsExtension(false)]);

    const fields = extractExternallyIssuedCertificateFields(issued);

    expect(fields.keyAlgorithm ?? "RSA_2048").toBe("RSA_3072");
    expect(fields.signatureAlgorithm ?? "RSA-SHA256").toBe("RSA-SHA384");
  });
});

describe("resolveCertificateStatus", () => {
  const future = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
  const past = new Date(Date.now() - 24 * 60 * 60 * 1000);

  it("derives revoked > expired > renewed > active from the stored columns", () => {
    expect(resolveCertificateStatus({ status: CertStatus.REVOKED, notAfter: past })).toBe(CertStatus.REVOKED);
    expect(
      resolveCertificateStatus({ status: CertStatus.ACTIVE, notAfter: past, renewedByCertificateId: "next" })
    ).toBe(CertStatus.EXPIRED);
    expect(
      resolveCertificateStatus({ status: CertStatus.ACTIVE, notAfter: future, renewedByCertificateId: "next" })
    ).toBe(CertStatus.RENEWED);
    expect(resolveCertificateStatus({ status: CertStatus.ACTIVE, notAfter: future })).toBe(CertStatus.ACTIVE);
  });
});

describe("resolveCurrentCertificateStatus", () => {
  const future = new Date(Date.now() + daysToMillisecond(30));
  const past = new Date(Date.now() - daysToMillisecond(1));

  it("returns deleted over every other state", () => {
    const deletedAt = new Date();
    expect(resolveCurrentCertificateStatus({ status: CertStatus.REVOKED, notAfter: past, deletedAt })).toBe(
      CertStatus.DELETED
    );
    expect(resolveCurrentCertificateStatus({ status: CertStatus.ACTIVE, notAfter: future, deletedAt })).toBe(
      CertStatus.DELETED
    );
  });

  it("falls back to the validity status when the certificate is not deleted", () => {
    expect(resolveCurrentCertificateStatus({ status: CertStatus.ACTIVE, notAfter: past, deletedAt: null })).toBe(
      CertStatus.EXPIRED
    );
    expect(
      resolveCurrentCertificateStatus({ status: CertStatus.ACTIVE, notAfter: future, renewedByCertificateId: "next" })
    ).toBe(CertStatus.RENEWED);
    expect(resolveCurrentCertificateStatus({ status: CertStatus.REVOKED, notAfter: past })).toBe(CertStatus.REVOKED);
  });

  it("evaluates expiry at the given time", () => {
    const before = new Date(past.getTime() - daysToMillisecond(1));
    expect(resolveCurrentCertificateStatus({ status: CertStatus.ACTIVE, notAfter: past }, before)).toBe(
      CertStatus.ACTIVE
    );
  });
});

describe("getSerialNumberSpellings", () => {
  it("covers a serial stored with a leading zero byte and the same serial parsed without it", () => {
    const stored = `00${"ab".repeat(19)}`;
    const parsed = "ab".repeat(19);

    expect(getSerialNumberSpellings(parsed)).toContain(stored);
    expect(getSerialNumberSpellings(stored)).toContain(parsed);
  });

  it.each([16, 20])("covers a %i-byte serial stored with the DER sign byte", (byteCount) => {
    const parsed = `9f${"ab".repeat(byteCount - 1)}`;
    const stored = `00${parsed}`;

    expect(getSerialNumberSpellings(parsed)).toContain(stored);
    expect(getSerialNumberSpellings(stored)).toContain(parsed);
  });

  it("adds no sign byte spelling to a serial whose top bit is clear", () => {
    expect(getSerialNumberSpellings(`7f${"ab".repeat(15)}`)).not.toContain(`007f${"ab".repeat(15)}`);
  });

  it("covers a stored serial whose second byte starts with a zero digit", () => {
    const stored = `000a${"bc".repeat(18)}`;
    const parsed = `0a${"bc".repeat(18)}`;

    expect(getSerialNumberSpellings(parsed)).toContain(stored);
    expect(getSerialNumberSpellings(stored)).toContain(parsed);
  });
});

describe("deleted certificate guards", () => {
  const deletedAt = new Date("2026-10-20T14:38:27.000Z");
  const certificate = { friendlyName: "web", commonName: "web.example.com", serialNumber: "0a1b2c" };

  it("lets a certificate that was never deleted through", () => {
    expect(() => assertCertificateMaterialAvailable(certificate)).not.toThrow();
    expect(() => assertCertificateNotDeleted({ ...certificate, deletedAt: null })).not.toThrow();
  });

  it("refuses the certificate and private key of a deleted certificate, naming it and the date", () => {
    expect(() => assertCertificateMaterialAvailable({ ...certificate, deletedAt })).toThrow(
      new BadRequestError({
        message:
          "Certificate 'web' was deleted on 2026-10-20T14:38:27.000Z. Its certificate and private key are no longer available."
      })
    );
  });

  it("refuses to act on a deleted certificate", () => {
    expect(() => assertCertificateNotDeleted({ ...certificate, deletedAt })).toThrow(BadRequestError);
    expect(() => assertCertificateNotDeleted({ ...certificate, deletedAt })).toThrow(
      "Certificate 'web' was deleted on 2026-10-20T14:38:27.000Z. It can no longer be renewed or changed."
    );
  });

  it("falls back to the common name and then the serial number when the name is empty", () => {
    expect(getCertificateDisplayName({ ...certificate, friendlyName: "" })).toBe("web.example.com");
    expect(getCertificateDisplayName({ ...certificate, friendlyName: "", commonName: "" })).toBe("0a1b2c");
  });
});

describe("revoked certificate guard", () => {
  const revokedAt = new Date("2026-11-28T09:15:00.000Z");
  const certificate = { friendlyName: "", commonName: "", serialNumber: "0a1b2c" };

  it.each([CertStatus.ACTIVE, CertStatus.EXPIRED])("lets a certificate with the status %s through", (status) => {
    expect(() => assertCertificateNotRevoked({ ...certificate, status, revokedAt: null })).not.toThrow();
  });

  it("refuses a revoked certificate, naming it and the date", () => {
    expect(() => assertCertificateNotRevoked({ ...certificate, status: CertStatus.REVOKED, revokedAt })).toThrow(
      new BadRequestError({
        message: "Certificate '0a1b2c' was revoked on 2026-11-28T09:15:00.000Z. It can no longer be renewed."
      })
    );
  });

  it("refuses a revoked certificate that has no revocation date", () => {
    expect(() =>
      assertCertificateNotRevoked({ ...certificate, commonName: "web.example.com", status: CertStatus.REVOKED })
    ).toThrow("Certificate 'web.example.com' was revoked. It can no longer be renewed.");
  });
});

describe("normalizePemText", () => {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const pkcs8Pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString().trim();
  const pkcs1Pem = privateKey.export({ type: "pkcs1", format: "pem" }).toString().trim();
  const lines = pkcs8Pem.split("\n");

  const damagedVariants: Record<string, string> = {
    "newlines removed": lines.join(""),
    "newlines replaced with spaces": lines.join(" "),
    "double-escaped newlines": lines.join("\\n"),
    "indented lines": lines.map((line) => `    ${line}`).join("\n"),
    "non-breaking spaces": lines.join("\n\u00a0"),
    "zero-width spaces": lines.join("\n\u200b"),
    "en dashes in the armor": pkcs8Pem.replace(/-----/g, "\u2013\u2013\u2013\u2013\u2013"),
    "blank line in the body": [...lines.slice(0, 3), "", ...lines.slice(3)].join("\n")
  };

  test.each(Object.entries(damagedVariants))("repairs a private key with %s", (_, damaged) => {
    expect(() => createPrivateKey(damaged)).toThrow();
    expect(normalizePemText(damaged)).toBe(pkcs8Pem);
    expect(() => createPrivateKey(normalizePemText(damaged))).not.toThrow();
  });

  test("canonicalizes parseable variants", () => {
    expect(normalizePemText(lines.join("\r\n"))).toBe(pkcs8Pem);
    expect(normalizePemText(`Bag Attributes\n    localKeyID: 01 02\n${pkcs8Pem}`)).toBe(pkcs8Pem);
  });

  test("leaves well-formed PEM unchanged", () => {
    expect(normalizePemText(pkcs8Pem)).toBe(pkcs8Pem);
    expect(normalizePemText(pkcs1Pem)).toBe(pkcs1Pem);
  });

  test("keeps every block of a multi-block bundle in order", () => {
    const bundle = `${pkcs8Pem}\n${pkcs1Pem}`;
    expect(normalizePemText(bundle.replace(/\n/g, ""))).toBe(bundle);
  });

  test("returns trimmed input when no PEM block is found", () => {
    expect(normalizePemText("  not a pem  ")).toBe("not a pem");
  });

  test("returns the input untouched when any block cannot be rebuilt", () => {
    const damagedSecond = `${pkcs8Pem}\n${pkcs1Pem.replace("END RSA PRIVATE KEY", "END PRIVATE KEY")}`;
    expect(normalizePemText(`  ${damagedSecond}  `)).toBe(damagedSecond);
  });
});

describe("parsePemCertificateChain", () => {
  beforeAll(() => {
    x509.cryptoProvider.set(webcrypto as unknown as Crypto);
  });

  const makeCertPem = async (commonName: string) => {
    const keys = await webcrypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    const cert = await x509.X509CertificateGenerator.createSelfSigned({
      name: `CN=${commonName}`,
      keys: keys as CryptoKeyPair,
      signingAlgorithm: { name: "ECDSA", hash: "SHA-256" },
      notBefore: new Date(),
      notAfter: new Date(Date.now() + 86_400_000)
    });
    return cert.toString("pem");
  };

  test("parses every certificate in the chain", async () => {
    const chain = `${await makeCertPem("Intermediate")}\n${await makeCertPem("Root")}`;
    expect(parsePemCertificateChain(chain)?.map((cert) => cert.subject)).toEqual(["CN=Intermediate", "CN=Root"]);
  });

  test("rejects a chain with a block that does not split out", async () => {
    const root = (await makeCertPem("Root")).replace("END CERTIFICATE", "END X509 CERTIFICATE");
    expect(parsePemCertificateChain(`${await makeCertPem("Intermediate")}\n${root}`)).toBeNull();
  });

  test("rejects a chain with a block that does not parse", async () => {
    const rootLines = (await makeCertPem("Root")).split("\n");
    rootLines[2] = `${rootLines[2].slice(0, 5)}!${rootLines[2].slice(6)}`;
    expect(parsePemCertificateChain(`${await makeCertPem("Intermediate")}\n${rootLines.join("\n")}`)).toBeNull();
  });
});

describe("linkRenewedCertificate", () => {
  type TRow = { id: string; renewedByCertificateId?: string | null; orderId?: string | null };

  const dal = (...rows: TRow[]) => {
    const byId = new Map(rows.map((row) => [row.id, row]));
    return {
      findById: vi.fn(async (id: string) => byId.get(id)),
      updateById: vi.fn()
    } as unknown as Parameters<typeof linkRenewedCertificate>[0] & { updateById: ReturnType<typeof vi.fn> };
  };

  it("links both ways and carries the order over", async () => {
    const certificateDAL = dal({ id: "a", orderId: "order-1" });

    await linkRenewedCertificate(certificateDAL, "a", "c");

    expect(certificateDAL.updateById).toHaveBeenCalledWith(
      "c",
      { renewedFromCertificateId: "a", orderId: "order-1" },
      undefined
    );
    expect(certificateDAL.updateById).toHaveBeenCalledWith("a", { renewedByCertificateId: "c" }, undefined);
  });

  it("links a renewal of an already-renewed certificate to the latest one in its chain", async () => {
    const certificateDAL = dal({ id: "a", renewedByCertificateId: "b" }, { id: "b" });

    await linkRenewedCertificate(certificateDAL, "a", "c");

    expect(certificateDAL.updateById).toHaveBeenCalledWith("c", { renewedFromCertificateId: "b" }, undefined);
    expect(certificateDAL.updateById).toHaveBeenCalledWith("b", { renewedByCertificateId: "c" }, undefined);
    expect(certificateDAL.updateById, "the old certificate keeps its first replacement").not.toHaveBeenCalledWith(
      "a",
      expect.anything(),
      undefined
    );
  });

  it("links to the end of a long chain", async () => {
    const chain = Array.from({ length: 25 }, (_, i) => ({ id: `c${i}`, renewedByCertificateId: `c${i + 1}` }));
    const certificateDAL = dal(...chain, { id: "c25" });

    await linkRenewedCertificate(certificateDAL, "c0", "new");

    expect(certificateDAL.updateById).toHaveBeenCalledWith("new", { renewedFromCertificateId: "c25" }, undefined);
    expect(certificateDAL.updateById).toHaveBeenCalledWith("c25", { renewedByCertificateId: "new" }, undefined);
  });

  it("leaves the new certificate unlinked when the chain loops", async () => {
    const certificateDAL = dal(
      { id: "c0", renewedByCertificateId: "c1" },
      { id: "c1", renewedByCertificateId: "c2" },
      { id: "c2", renewedByCertificateId: "c0" }
    );

    await linkRenewedCertificate(certificateDAL, "c0", "new");

    expect(certificateDAL.updateById).toHaveBeenCalledWith("new", { renewedFromCertificateId: null }, undefined);
    expect(certificateDAL.updateById, "no certificate in the chain loses its replacement").not.toHaveBeenCalledWith(
      expect.stringMatching(/^c/),
      expect.objectContaining({ renewedByCertificateId: "new" }),
      undefined
    );
  });

  it("relinks a certificate that already replaced the original without walking onto itself", async () => {
    const certificateDAL = dal({ id: "a", renewedByCertificateId: "c" }, { id: "c" });

    await linkRenewedCertificate(certificateDAL, "a", "c");

    expect(certificateDAL.updateById).toHaveBeenCalledWith("c", { renewedFromCertificateId: "a" }, undefined);
    expect(certificateDAL.updateById).toHaveBeenCalledWith("a", { renewedByCertificateId: "c" }, undefined);
  });
});

describe("generatePkcs12FromCertificate", () => {
  beforeAll(() => {
    x509.cryptoProvider.set(webcrypto as unknown as Crypto);
  });

  const PASSWORD = "Correct-Horse-Battery-7";
  const ECDSA_P256 = { name: "ECDSA", namedCurve: "P-256" };
  const RSA_SHA256 = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256", publicExponent: new Uint8Array([1, 0, 1]) };
  const derOf = (pem: string) => Buffer.from(new x509.X509Certificate(pem).rawData);

  const makeCa = async (algorithm: "ec" | "rsa") => {
    const keys = (await webcrypto.subtle.generateKey(
      algorithm === "ec" ? ECDSA_P256 : { ...RSA_SHA256, modulusLength: 2048 },
      true,
      ["sign", "verify"]
    )) as CryptoKeyPair;
    const signingAlgorithm =
      algorithm === "ec" ? { name: "ECDSA", hash: "SHA-256" } : { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" };
    const cert = await x509.X509CertificateGenerator.createSelfSigned({
      serialNumber: "01",
      name: `CN=${algorithm.toUpperCase()} Root`,
      keys,
      signingAlgorithm,
      notBefore: new Date(),
      notAfter: new Date(Date.now() + 86_400_000),
      extensions: [new x509.BasicConstraintsExtension(true, undefined, true)]
    });
    return { keys, signingAlgorithm, pem: cert.toString("pem") };
  };

  const issueRsaLeaf = async (ca: Awaited<ReturnType<typeof makeCa>>) => {
    const keys = (await webcrypto.subtle.generateKey({ ...RSA_SHA256, modulusLength: 2048 }, true, [
      "sign",
      "verify"
    ])) as CryptoKeyPair;
    const cert = await x509.X509CertificateGenerator.create({
      serialNumber: "02",
      subject: "CN=leaf.example.com",
      issuer: new x509.X509Certificate(ca.pem).subject,
      publicKey: keys.publicKey,
      signingKey: ca.keys.privateKey,
      signingAlgorithm: ca.signingAlgorithm,
      notBefore: new Date(),
      notAfter: new Date(Date.now() + 86_400_000)
    });
    const keyObject = createPrivateKey({
      key: Buffer.from(await webcrypto.subtle.exportKey("pkcs8", keys.privateKey)),
      format: "der",
      type: "pkcs8"
    });
    return {
      pem: cert.toString("pem"),
      privateKey: keyObject.export({ format: "pem", type: "pkcs8" }).toString(),
      pkcs8: keyObject.export({ format: "der", type: "pkcs8" })
    };
  };

  const readWithPkijs = async (pfxBytes: Buffer, password: string) => {
    const pfx = pkijs.PFX.fromBER(toArrayBuffer(pfxBytes));
    await pfx.parseInternalValues({ password: toArrayBuffer(Buffer.from(password, "utf8")), checkIntegrity: true });
    const authenticatedSafe = pfx.parsedValue?.authenticatedSafe as pkijs.AuthenticatedSafe;
    await authenticatedSafe.parseInternalValues({ safeContents: [{}, {}] });
    const { safeContents } = authenticatedSafe.parsedValue as { safeContents: { value: pkijs.SafeContents }[] };
    const bags = safeContents.flatMap((contents) => contents.value.safeBags);

    const certificateBags = bags.filter((bag) => bag.bagValue instanceof pkijs.CertBag);
    const keyBag = bags.find((bag) => bag.bagValue instanceof pkijs.PKCS8ShroudedKeyBag);
    const shroudedKey = keyBag?.bagValue as pkijs.PKCS8ShroudedKeyBag;

    const localKeyIdOf = (bag?: pkijs.SafeBag) => {
      const value = bag?.bagAttributes?.find((attribute) => attribute.type === "1.2.840.113549.1.9.21")?.values[0] as
        | asn1js.OctetString
        | undefined;
      return Buffer.from(value?.valueBlock.valueHexView ?? []);
    };
    const friendlyNameOf = (bag?: pkijs.SafeBag) =>
      (
        bag?.bagAttributes?.find((attribute) => attribute.type === "1.2.840.113549.1.9.20")?.values[0] as
          | asn1js.BmpString
          | undefined
      )?.valueBlock.value;

    return {
      pfx,
      shroudedKey,
      certificateDers: certificateBags.map((bag) =>
        Buffer.from(((bag.bagValue as pkijs.CertBag).certValue as asn1js.OctetString).valueBlock.valueHexView)
      ),
      certificateLocalKeyId: localKeyIdOf(certificateBags[0]),
      keyLocalKeyId: localKeyIdOf(keyBag),
      certificateFriendlyNames: certificateBags.map(friendlyNameOf),
      keyFriendlyName: friendlyNameOf(keyBag),
      // Decrypted by OpenSSL, not pkijs, so the key's encryption is checked against another reader
      decryptKeyWithOpenSsl: () =>
        createPrivateKey({
          key: Buffer.from(shroudedKey.toSchema().toBER(false)),
          format: "der",
          type: "pkcs8",
          passphrase: password
        }).export({ format: "der", type: "pkcs8" })
    };
  };

  test("keeps the issued bytes of a certificate an EC CA signed, and keeps the EC CA in the chain", async () => {
    const ca = await makeCa("ec");
    const leaf = await issueRsaLeaf(ca);

    const pfx = await generatePkcs12FromCertificate({
      certificate: leaf.pem,
      certificateChain: ca.pem,
      privateKey: leaf.privateKey,
      password: PASSWORD,
      alias: "leaf"
    });

    const { certificateDers } = await readWithPkijs(pfx, PASSWORD);
    expect(certificateDers).toEqual([derOf(leaf.pem), derOf(ca.pem)]);
  });

  test("keeps the issued bytes of a certificate an RSA CA signed", async () => {
    const ca = await makeCa("rsa");
    const leaf = await issueRsaLeaf(ca);

    const pfx = await generatePkcs12FromCertificate({
      certificate: leaf.pem,
      certificateChain: ca.pem,
      privateKey: leaf.privateKey,
      password: PASSWORD,
      alias: "leaf"
    });

    const { certificateDers } = await readWithPkijs(pfx, PASSWORD);
    expect(certificateDers).toEqual([derOf(leaf.pem), derOf(ca.pem)]);
  });

  test("pairs the key with the certificate by its real SHA-1 thumbprint", async () => {
    const ca = await makeCa("ec");
    const leaf = await issueRsaLeaf(ca);

    const pfx = await generatePkcs12FromCertificate({
      certificate: leaf.pem,
      certificateChain: ca.pem,
      privateKey: leaf.privateKey,
      password: PASSWORD,
      alias: "leaf"
    });

    const thumbprint = createHash("sha1").update(derOf(leaf.pem)).digest();
    const { certificateLocalKeyId, keyLocalKeyId } = await readWithPkijs(pfx, PASSWORD);
    expect(certificateLocalKeyId).toEqual(thumbprint);
    expect(keyLocalKeyId).toEqual(thumbprint);
  });

  test("names the certificate and its key with the alias, which keytool lists the entry under and the .p12 import reads back as its alias", async () => {
    const ca = await makeCa("ec");
    const leaf = await issueRsaLeaf(ca);

    const pfx = await generatePkcs12FromCertificate({
      certificate: leaf.pem,
      certificateChain: ca.pem,
      privateKey: leaf.privateKey,
      password: PASSWORD,
      alias: "web-01"
    });

    const { certificateFriendlyNames, keyFriendlyName } = await readWithPkijs(pfx, PASSWORD);
    expect(certificateFriendlyNames).toEqual(["web-01", undefined]);
    expect(keyFriendlyName).toBe("web-01");
  });

  test("protects the file with SHA-1 and 2048 iterations: the MAC, and PBKDF2 for the key's AES-256-CBC encryption", async () => {
    const ca = await makeCa("rsa");
    const leaf = await issueRsaLeaf(ca);

    const pfxBytes = await generatePkcs12FromCertificate({
      certificate: leaf.pem,
      certificateChain: "",
      privateKey: leaf.privateKey,
      password: PASSWORD,
      alias: "leaf"
    });

    const { pfx, shroudedKey } = await readWithPkijs(pfxBytes, PASSWORD);
    expect(pfx.macData?.mac.digestAlgorithm.algorithmId).toBe(pkijs.id_sha1);
    expect(pfx.macData?.iterations).toBe(2048);
    expect(pfx.macData?.macSalt.valueBlock.valueHexView.byteLength).toBe(8);

    expect(shroudedKey.encryptionAlgorithm.algorithmId).toBe("1.2.840.113549.1.5.13");
    const pbes2 = new pkijs.PBES2Params({ schema: shroudedKey.encryptionAlgorithm.algorithmParams });
    const pbkdf2 = new pkijs.PBKDF2Params({ schema: pbes2.keyDerivationFunc.algorithmParams });
    expect(pbkdf2.prf, "PRF left out, which means hmacWithSHA1").toBeUndefined();
    expect(pbkdf2.iterationCount).toBe(2048);
    // The key Windows imported from a .pfx with pkijs's 64-byte salt couldn't be opened
    expect((pbkdf2.salt as asn1js.OctetString).valueBlock.valueHexView.byteLength).toBe(8);
    expect(pbes2.encryptionScheme.algorithmId, "aes256-CBC").toBe("2.16.840.1.101.3.4.1.42");
  });

  test("encrypts the private key so it decrypts to the same key with the password, and refuses a wrong password", async () => {
    const ca = await makeCa("rsa");
    const leaf = await issueRsaLeaf(ca);

    const pfx = await generatePkcs12FromCertificate({
      certificate: leaf.pem,
      certificateChain: ca.pem,
      privateKey: leaf.privateKey,
      password: PASSWORD,
      alias: "leaf"
    });

    expect((await readWithPkijs(pfx, PASSWORD)).decryptKeyWithOpenSsl()).toEqual(leaf.pkcs8);
    await expect(readWithPkijs(pfx, "Wrong-Password-1")).rejects.toThrow();
  });

  test("encrypts the key with 3DES when asked, for Windows Server 2016 and earlier, and changes nothing else", async () => {
    const ca = await makeCa("ec");
    const leaf = await issueRsaLeaf(ca);
    const params = {
      certificate: leaf.pem,
      certificateChain: ca.pem,
      privateKey: leaf.privateKey,
      password: PASSWORD,
      alias: "leaf"
    };

    const pfxBytes = await generatePkcs12FromCertificate({ ...params, keyEncryption: Pkcs12KeyEncryption.TripleDes });

    const legacy = await readWithPkijs(pfxBytes, PASSWORD);
    expect(legacy.shroudedKey.encryptionAlgorithm.algorithmId, "pbeWithSHAAnd3-KeyTripleDES-CBC").toBe(
      "1.2.840.113549.1.12.1.3"
    );
    const pbeParams = legacy.shroudedKey.encryptionAlgorithm.algorithmParams as asn1js.Sequence;
    const [salt, iterations] = pbeParams.valueBlock.value as [asn1js.OctetString, asn1js.Integer];
    expect(salt.valueBlock.valueHexView.byteLength).toBe(8);
    expect(iterations.valueBlock.valueDec).toBe(2048);
    expect(legacy.pfx.macData?.mac.digestAlgorithm.algorithmId).toBe(pkijs.id_sha1);
    expect(legacy.pfx.macData?.iterations).toBe(2048);
    expect(legacy.decryptKeyWithOpenSsl()).toEqual(leaf.pkcs8);

    const current = await readWithPkijs(await generatePkcs12FromCertificate(params), PASSWORD);
    expect(current.shroudedKey.encryptionAlgorithm.algorithmId).toBe("1.2.840.113549.1.5.13");
    expect(legacy.certificateDers).toEqual([derOf(leaf.pem), derOf(ca.pem)]);
    expect(legacy.certificateDers).toEqual(current.certificateDers);
    expect(legacy.keyLocalKeyId).toEqual(current.keyLocalKeyId);
    expect(legacy.keyFriendlyName).toBe("leaf");
  });

  test("a 3DES key bag and its MAC both take the password from node-forge, so a password UTF-8 can't carry still opens it", async () => {
    const ca = await makeCa("rsa");
    const leaf = await issueRsaLeaf(ca);
    const password = "Passw0rd-\ud800-€";

    const pfx = await generatePkcs12FromCertificate({
      certificate: leaf.pem,
      certificateChain: "",
      privateKey: leaf.privateKey,
      password,
      alias: "",
      keyEncryption: Pkcs12KeyEncryption.TripleDes
    });

    const p12 = forge.pkcs12.pkcs12FromAsn1(
      forge.asn1.fromDer(forge.util.createBuffer(pfx.toString("binary"))),
      true,
      password
    );
    const forgeKey = p12.getBags({ bagType: forge.pki.oids.pkcs8ShroudedKeyBag })[
      forge.pki.oids.pkcs8ShroudedKeyBag
    ]?.[0].key as forge.pki.rsa.PrivateKey;
    expect(createPrivateKey(forge.pki.privateKeyToPem(forgeKey)).export({ format: "der", type: "pkcs8" })).toEqual(
      leaf.pkcs8
    );
  });

  test("can be read by node-forge when the password has an unpaired surrogate, which UTF-8 can't carry", async () => {
    const ca = await makeCa("rsa");
    const leaf = await issueRsaLeaf(ca);
    const password = "Passw0rd-\ud800-1234";

    const pfx = await generatePkcs12FromCertificate({
      certificate: leaf.pem,
      certificateChain: "",
      privateKey: leaf.privateKey,
      password,
      alias: "leaf"
    });

    const p12 = forge.pkcs12.pkcs12FromAsn1(
      forge.asn1.fromDer(forge.util.createBuffer(pfx.toString("binary"))),
      password
    );
    const forgeKey = p12.getBags({ bagType: forge.pki.oids.pkcs8ShroudedKeyBag })[
      forge.pki.oids.pkcs8ShroudedKeyBag
    ]?.[0].key as forge.pki.rsa.PrivateKey;
    expect(createPrivateKey(forge.pki.privateKeyToPem(forgeKey)).export({ format: "der", type: "pkcs8" })).toEqual(
      leaf.pkcs8
    );
  });

  test.each([
    ["accented letters and a euro sign", "P\u00e4ssw\u00f6rd-\u20ac-1234"],
    ["an emoji", "Passw0rd-\u{1F600}-1234"]
  ])(
    "derives the key from a password with %s the way node-forge does, so Infisical's .p12 import reads it",
    async (_description, password) => {
      const ca = await makeCa("rsa");
      const leaf = await issueRsaLeaf(ca);

      const pfx = await generatePkcs12FromCertificate({
        certificate: leaf.pem,
        certificateChain: "",
        privateKey: leaf.privateKey,
        password,
        alias: "leaf"
      });

      const { pfx: parsed, decryptKeyWithOpenSsl } = await readWithPkijs(pfx, password);

      const p12 = forge.pkcs12.pkcs12FromAsn1(
        forge.asn1.fromDer(forge.util.createBuffer(pfx.toString("binary"))),
        password
      );
      const forgeKey = p12.getBags({ bagType: forge.pki.oids.pkcs8ShroudedKeyBag })[
        forge.pki.oids.pkcs8ShroudedKeyBag
      ]?.[0].key as forge.pki.rsa.PrivateKey;
      expect(createPrivateKey(forge.pki.privateKeyToPem(forgeKey)).export({ format: "der", type: "pkcs8" })).toEqual(
        leaf.pkcs8
      );

      // OpenSSL takes the password as UTF-8, which gives a different key
      expect(decryptKeyWithOpenSsl).toThrow();

      // Recomputes the MAC per RFC 7292 Appendix B.2, independently of pkijs. The openssl pkcs12 CLI can't check this: when
      // the MAC fails, it retries with the legacy byte-wise password encoding and accepts a MAC built from it.
      const macData = parsed.macData as pkijs.MacData;
      expect(macData.mac.digestAlgorithm.algorithmId).toBe("1.3.14.3.2.26");
      const hashLength = 20;
      const blockLength = 64;
      const deriveMacKey = (passwordBytes: Buffer) => {
        const fill = (bytes: Buffer) =>
          Buffer.from(
            Array.from(
              { length: blockLength * Math.ceil(bytes.length / blockLength) },
              (_, i) => bytes[i % bytes.length]
            )
          );
        let digest = Buffer.concat([
          Buffer.alloc(blockLength, 3),
          fill(Buffer.from(macData.macSalt.getValue())),
          fill(passwordBytes)
        ]);
        for (let i = 0; i < (macData.iterations ?? 1); i += 1) digest = createHash("sha1").update(digest).digest();
        return digest;
      };
      const macWith = (passwordBytes: Buffer) => {
        const key = deriveMacKey(passwordBytes);
        expect(key.length).toBe(hashLength);
        return createHmac("sha1", key)
          .update(Buffer.from((parsed.authSafe.content as asn1js.OctetString).getValue()))
          .digest();
      };
      const bmpPassword = Buffer.concat([Buffer.from(password, "utf16le").swap16(), Buffer.alloc(2)]);
      const byteWisePassword = Buffer.concat([
        Buffer.from(Array.from(Buffer.from(password, "utf8")).flatMap((byte) => [0, byte])),
        Buffer.alloc(2)
      ]);
      const storedMac = Buffer.from(macData.mac.digest.getValue());

      expect(macWith(bmpPassword)).toEqual(storedMac);
      expect(macWith(byteWisePassword)).not.toEqual(storedMac);
    }
  );

  test("can be read by node-forge, which Infisical's own .p12 import uses", async () => {
    const ca = await makeCa("rsa");
    const leaf = await issueRsaLeaf(ca);

    const pfx = await generatePkcs12FromCertificate({
      certificate: leaf.pem,
      certificateChain: ca.pem,
      privateKey: leaf.privateKey,
      password: PASSWORD,
      alias: "leaf"
    });

    const p12 = forge.pkcs12.pkcs12FromAsn1(
      forge.asn1.fromDer(forge.util.createBuffer(pfx.toString("binary"))),
      PASSWORD
    );
    expect(p12.getBags({ bagType: forge.pki.oids.certBag })[forge.pki.oids.certBag]).toHaveLength(2);
    const keyBags = p12.getBags({ bagType: forge.pki.oids.pkcs8ShroudedKeyBag })[forge.pki.oids.pkcs8ShroudedKeyBag];
    expect(keyBags).toHaveLength(1);
    expect(keyBags?.[0].key).toBeTruthy();
  });

  test("skips chain entries that are not certificates", async () => {
    const ca = await makeCa("ec");
    const leaf = await issueRsaLeaf(ca);

    const pfx = await generatePkcs12FromCertificate({
      certificate: leaf.pem,
      certificateChain: `${ca.pem}\n-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----`,
      privateKey: leaf.privateKey,
      password: PASSWORD,
      alias: "leaf"
    });

    expect((await readWithPkijs(pfx, PASSWORD)).certificateDers).toEqual([derOf(leaf.pem), derOf(ca.pem)]);
  });

  test("refuses a key that is not RSA", async () => {
    const ca = await makeCa("ec");
    const ecKey = generateKeyPairSync("ec", { namedCurve: "P-256" })
      .privateKey.export({ format: "pem", type: "pkcs8" })
      .toString();

    await expect(
      generatePkcs12FromCertificate({
        certificate: ca.pem,
        certificateChain: "",
        privateKey: ecKey,
        password: PASSWORD,
        alias: "ca"
      })
    ).rejects.toThrow("PKCS#12 export is not supported for this key type. Use PEM format instead.");
  });

  test("refuses a blank password", async () => {
    const ca = await makeCa("rsa");
    const leaf = await issueRsaLeaf(ca);

    await expect(
      generatePkcs12FromCertificate({
        certificate: leaf.pem,
        certificateChain: "",
        privateKey: leaf.privateKey,
        password: "   ",
        alias: "leaf"
      })
    ).rejects.toThrow("Password is required for PKCS12 keystore generation");
  });
});

describe("assertSignatureAlgorithmsMatch", () => {
  test("refuses a certificate whose outer signature algorithm differs from the signed one", async () => {
    const alg = { name: "ECDSA", namedCurve: "P-256", hash: "SHA-256" };
    const keys = (await webcrypto.subtle.generateKey(alg, true, ["sign", "verify"])) as CryptoKeyPair;
    const certificate = await x509.X509CertificateGenerator.createSelfSigned({
      name: "CN=Signer",
      serialNumber: "01",
      notBefore: new Date(),
      notAfter: new Date(Date.now() + 24 * 60 * 60 * 1000),
      signingAlgorithm: alg,
      keys
    });
    const asn = AsnConvert.parse(certificate.rawData, Certificate);
    asn.signatureAlgorithm = new AlgorithmIdentifier({ algorithm: "1.3.6.1.5.5.7.6.45" });
    const relabelled = new x509.X509Certificate(AsnConvert.serialize(asn));

    expect(() => assertSignatureAlgorithmsMatch([certificate])).not.toThrow();
    expect(() => assertSignatureAlgorithmsMatch([certificate, relabelled])).toThrow(BadRequestError);
  });

  test("refuses a certificate with NULL parameters on matching composite signature algorithms or composite public key", async () => {
    const alg = { name: "ECDSA", namedCurve: "P-256", hash: "SHA-256" };
    const keys = (await webcrypto.subtle.generateKey(alg, true, ["sign", "verify"])) as CryptoKeyPair;
    const base = await x509.X509CertificateGenerator.createSelfSigned({
      name: "CN=Composite",
      serialNumber: "02",
      notBefore: new Date(),
      notAfter: new Date(Date.now() + 24 * 60 * 60 * 1000),
      signingAlgorithm: alg,
      keys
    });
    const asnNull = new Uint8Array([0x05, 0x00]).buffer;

    const withSigParams = AsnConvert.parse(base.rawData, Certificate);
    withSigParams.tbsCertificate.signature = new AlgorithmIdentifier({
      algorithm: "1.3.6.1.5.5.7.6.45",
      parameters: asnNull
    });
    withSigParams.signatureAlgorithm = new AlgorithmIdentifier({
      algorithm: "1.3.6.1.5.5.7.6.45",
      parameters: asnNull
    });
    expect(() =>
      assertSignatureAlgorithmsMatch([new x509.X509Certificate(AsnConvert.serialize(withSigParams))])
    ).toThrow(BadRequestError);

    const withSpkiParams = AsnConvert.parse(base.rawData, Certificate);
    withSpkiParams.tbsCertificate.subjectPublicKeyInfo.algorithm = new AlgorithmIdentifier({
      algorithm: "1.3.6.1.5.5.7.6.45",
      parameters: asnNull
    });
    expect(() =>
      assertSignatureAlgorithmsMatch([new x509.X509Certificate(AsnConvert.serialize(withSpkiParams))])
    ).toThrow(BadRequestError);
  });

  test("identifies composite key and signature algorithms by OID without PQC OpenSSL registration", async () => {
    const alg = { name: "ECDSA", namedCurve: "P-256", hash: "SHA-256" };
    const keys = (await webcrypto.subtle.generateKey(alg, true, ["sign", "verify"])) as CryptoKeyPair;
    const base = await x509.X509CertificateGenerator.createSelfSigned({
      name: "CN=CompositeOID",
      serialNumber: "03",
      notBefore: new Date(),
      notAfter: new Date(Date.now() + 24 * 60 * 60 * 1000),
      signingAlgorithm: alg,
      keys
    });
    const asn = AsnConvert.parse(base.rawData, Certificate);
    asn.tbsCertificate.subjectPublicKeyInfo.algorithm = new AlgorithmIdentifier({ algorithm: "1.3.6.1.5.5.7.6.45" });
    asn.tbsCertificate.signature = new AlgorithmIdentifier({ algorithm: "1.3.6.1.5.5.7.6.45" });
    asn.signatureAlgorithm = new AlgorithmIdentifier({ algorithm: "1.3.6.1.5.5.7.6.45" });
    const compositeCert = new x509.X509Certificate(AsnConvert.serialize(asn));

    expect(extractCertificateAlgorithms(compositeCert)).toEqual({
      keyAlgorithm: CertKeyAlgorithm.MLDSA65_ECDSA_P256_SHA512,
      signatureAlgorithm: CertSignatureAlgorithm.MLDSA65_ECDSA_P256_SHA512
    });
    expect(containsCompositeCertificate(compositeCert.toString("pem"))).toBe(true);
  });
});
