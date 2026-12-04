import { createPrivateKey, generateKeyPairSync, webcrypto } from "node:crypto";

import * as x509 from "@peculiar/x509";

import { daysToMillisecond } from "@app/lib/dates";
import { BadRequestError } from "@app/lib/errors";

import {
  assertCertificateMaterialAvailable,
  assertCertificateNotDeleted,
  assertCertificateNotRevoked,
  buildCertificateBundle,
  CertificateThumbprintAlgorithm,
  extractCertificateFields,
  extractExternallyIssuedCertificateFields,
  getCertificateDisplayName,
  getSerialNumberSpellings,
  linkRenewedCertificate,
  normalizePemText,
  normalizeThumbprint,
  parseCertificateBody,
  parsePemCertificateChain,
  resolveCertificateStatus,
  resolveCurrentCertificateStatus
} from "./certificate-fns";
import { CertExtendedKeyUsage, CertKeyUsage, CertStatus } from "./certificate-types";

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
