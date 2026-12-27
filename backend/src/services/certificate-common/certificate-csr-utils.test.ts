import { KeyObject, webcrypto } from "node:crypto";

import { CertificationRequest, CertificationRequestInfo } from "@peculiar/asn1-csr";
import { AsnConvert } from "@peculiar/asn1-schema";
import { AlgorithmIdentifier, id_ce_subjectAltName, SubjectPublicKeyInfo } from "@peculiar/asn1-x509";
import * as x509 from "@peculiar/x509";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { extractAlgorithmsFromCSR } from "@app/lib/certificates/csr";
import { keyAlgorithmToAlgCfg } from "@app/lib/certificates/x509-fns";
import { COMPOSITE_COMBINATIONS, getPqcCrypto, initializePqcSupport } from "@app/lib/crypto/pqc";
import { verifyPqcOpenSSLAvailability } from "@app/lib/crypto/pqc/pqc-openssl";
import { BadRequestError } from "@app/lib/errors";
import { CertKeyAlgorithm, CertSignatureAlgorithm } from "@app/services/certificate/certificate-types";

import {
  CertExtendedKeyUsageType,
  CertSubjectAlternativeNameType,
  CertSubjectAttributeType,
  CUSTOM_EXTENSION_PRESET_OIDS,
  TAltNameType
} from "./certificate-constants";
import {
  assertCsrKeyIssuable,
  assertCsrMatchesCertificate,
  extractCertificateRequestFromCSR,
  extractCsrEncodedNames,
  extractSubjectAltNames,
  generateLeafKeypairAndCsr,
  isRequestKeyOfCertificate
} from "./certificate-csr-utils";

describe("composite CSR validation without PQC OpenSSL", () => {
  const buildUnregisteredCompositeCsr = () => {
    const { oid } = COMPOSITE_COMBINATIONS[CertKeyAlgorithm.MLDSA65_ECDSA_P256_SHA512];
    const asn = new CertificationRequest({
      certificationRequestInfo: new CertificationRequestInfo({
        subjectPKInfo: new SubjectPublicKeyInfo({
          algorithm: new AlgorithmIdentifier({ algorithm: oid }),
          subjectPublicKey: new Uint8Array([1, 2, 3, 4]).buffer
        })
      }),
      signatureAlgorithm: new AlgorithmIdentifier({ algorithm: oid }),
      signature: new Uint8Array([5, 6, 7, 8]).buffer
    });
    return new x509.Pkcs10CertificateRequest(AsnConvert.serialize(asn));
  };

  it("rejects a composite CSR for a classical CA and rejects unverifiable composite signatures before PQC registration", async () => {
    const csr = buildUnregisteredCompositeCsr();

    await expect(
      assertCsrKeyIssuable({ caName: "rsa-ca", caKeyAlgorithm: CertKeyAlgorithm.RSA_2048, csr })
    ).rejects.toThrow("Only a composite certificate authority");

    await expect(
      assertCsrKeyIssuable({
        caName: "composite-ca",
        caKeyAlgorithm: CertKeyAlgorithm.MLDSA87_ECDSA_P384_SHA512,
        csr
      })
    ).rejects.toThrow("signature doesn't verify against its public key");

    expect(extractAlgorithmsFromCSR(csr.toString("pem"))).toEqual({
      keyAlgorithm: CertKeyAlgorithm.MLDSA65_ECDSA_P256_SHA512,
      signatureAlgorithm: CertSignatureAlgorithm.MLDSA65_ECDSA_P256_SHA512
    });
  });
});

// the extraction every CSR-based enrollment shares; fixtures produced with openssl
const WINDOWS_ORDER_CSR = `-----BEGIN CERTIFICATE REQUEST-----
MIICmDCCAYACAQAwUzETMBEGCgmSJomT8ixkARkWA2NvbTEXMBUGCgmSJomT8ixk
ARkWB2V4YW1wbGUxFDASBgoJkiaJk/IsZAEZFgRjb3JwMQ0wCwYDVQQDDARob3N0
MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA27qIeF4mNPLlFMpuJAMt
z2+MZHGo+w4NgYXnXcTVhJix+2s7qLZxVbBJfp/694VNJNQzfASRT0AnQQ1HpRev
0Ldr7XCTPnzbuiINTCWlq1RUfASpxd6gcAmss0EkkRy7hMlCa3dDaRDCtPuRFZ8n
wNl9f5iaXIDZcY9L6T1o59J5eWLL3dj2kfWfAFigOMRdPJmdAYQTJEP4bj8xPb6E
bZ1NWkh7wXRjVexF52IUPEHSyA1yMHFwSegrK+lOZiacNMtpe8AYptJssCsw8xan
nr95anhyTJLoZc8h8Pbw/Fzk1bN5JHww3T5uG62r+CtUlZiklE/Lru5GCuQyIu2Q
uwIDAQABoAAwDQYJKoZIhvcNAQELBQADggEBAAQxdSyqjq6xr53vy819C11+grDv
q2W66rzdbMm3rQSAKNW0M7S4ZncpSFOISc2P2SZnAjJVFFHHLJoV49/+Uzz01t7/
b86Ikjbp7jcfvMMvKT8aYyXH8CSbZP+tEJJ8o4W/bIzFT/4S32ynYNReXgYoGkVZ
4uQeAy6Z/ak6yPnas11I8w7F4pI3rxaJJ1DCKcMRhv4x35GCkQX7ub/mjV1ONYWa
bg47JC07W+V9iqHjq+38lmK4coo/ZM9DnorwfrvVPk/JrilL73LWuHn5lHg58OJy
Z3RtwGPNCCMhVa30GZ/UHa36gBQYbQCw9yBvegnkR/J/jlfPb9PswCIGTMw=
-----END CERTIFICATE REQUEST-----`;

const FORWARD_ORDER_CSR = `-----BEGIN CERTIFICATE REQUEST-----
MIICmDCCAYACAQAwUzENMAsGA1UEAwwEaG9zdDEUMBIGCgmSJomT8ixkARkWBGNv
cnAxFzAVBgoJkiaJk/IsZAEZFgdleGFtcGxlMRMwEQYKCZImiZPyLGQBGRYDY29t
MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAuqOmBclhKgEdXp0hP+CG
v5gm4ue/LiBV1E9y+0wiKjnJb9jDw82AtDJY/WB8RF6B5dbYgaWFgM7Num5bPAnd
LdDgDs9clkxGZItmQou0YhWBeT2/QXnyMMXGFvx1VJh4Ratdf1PgxWuMaLSEa3yG
OYBlUXRY2vPXSEf3N7+DOr5T8hr0vI3x4JCn/JFRyQ1o4XR88ZTsuGprH/b+N3R6
QnGmsrYFmIy6kOALTFgJm21YDJm3XdoZmuj9sWG3CakPAwzb7IwkoxVL4H3zLOAG
n7Vr038N8fME7sVscHJUAxDhOiEmUA8+nvrLWLj+9c0ArAAT/4DfzsT/Yf6hqoyu
ywIDAQABoAAwDQYJKoZIhvcNAQELBQADggEBAHL89trQCy2vIaqYEZ30v2SUfRD9
r/Z7MVcf3AKfHmi4/LBIk6aOlfYQRKDIBaxqyUPfY/AC1HAjYF5whB9FEt/EJUsX
+GDEVw4EuJYqASR7Sdc2MQqTzCRoXn9vh1wyH16U6iO5Q6KZohynoedz+ynW9XR/
NXPr3XM2OUVOuVsa9s/hJEETMmfiI6TQ7vSeOy7ta+EOxSiOJL/NI+nHnycdBM38
FqRNLb9xTs/WFPr5y4Rgmfap+kEGQCGZPwsBqFPvPG1oaT86D17IyfmcfaZc9Buc
5S9pX4iGtS2KOsLImPU34nrHl4b6/l5rFWPiyq231xTDxCoH927Ix0OgR9k=
-----END CERTIFICATE REQUEST-----`;

const DOMAIN_COMPONENTS_ONLY_CSR = `-----BEGIN CERTIFICATE REQUEST-----
MIICiTCCAXECAQAwRDETMBEGCgmSJomT8ixkARkWA2NvbTEXMBUGCgmSJomT8ixk
ARkWB2V4YW1wbGUxFDASBgoJkiaJk/IsZAEZFgRjb3JwMIIBIjANBgkqhkiG9w0B
AQEFAAOCAQ8AMIIBCgKCAQEApJ2kp0kx4XB8+/5HJC1SYbldCqAe5M47Z2GHLKid
YPBxoPMYGCTmL7mTFEZ5b+dRfgNcJd336yyGzCB0EYRNunukXfJvNY8/s1as0DYf
TnZGfsbr5XkpovtN/EWTHsTc/Um8JNeMkJeymDJDW/uFviDZMne7YRPx/bj3EzxF
WMrA8QVeK3NrPYMjAtapJM6IXbBB5tIyP7liYtgMxMe9rM/uNQFzH1cvS8sqdhXD
wcmZe6jYadmQY+aMRVCuyaM8jItCkT8GpTuM+bvgh/E3NWOfyEXgbtD9VTXLuYiX
M86ZgeZ80ZHmht2sGjDy221fpmiK2e0hPfmmHS0PUaSUWQIDAQABoAAwDQYJKoZI
hvcNAQELBQADggEBAFrNHDBiTqAmZeTfWtF6gN0Yy6kpsIQIA++pLv3fBsxbECQJ
KAz605vQEKeqP7/f6wYiwFnbYnAlZS/E0r1rb+1s/5N3Lqs/WVOMBA9JTyEJT6xA
370d04fmGnpScG+Ro5MmEUa2TNE3BVv+1hmNCz574W1Ok9dMvZO9fn1uHiJFTrMC
d76KC3CN3UaoReeBMLNYaoe5CafeycPS3Z72FIQ8HxExAe+M08DV6HF4maCvZYvy
OvXfnX8nBFHhxGb0qJemsAa/3jYEJG1IVmOiciYpW7ar5KtmudG1UFO8c46htmNC
zxS2IdrWzTRnCoHr1BpBqkyCXx15lSj4Fx2tRdo=
-----END CERTIFICATE REQUEST-----`;

const NO_DOMAIN_COMPONENT_CSR = `-----BEGIN CERTIFICATE REQUEST-----
MIICYzCCAUsCAQAwHjENMAsGA1UEAwwEaG9zdDENMAsGA1UECgwEQWNtZTCCASIw
DQYJKoZIhvcNAQEBBQADggEPADCCAQoCggEBAMI4drvs4ayH0WG78HIjZRu5J6dz
GEY7yp3yh90WqwQl3Nnfd9JEwh6tVjwqp4N2YR6VDlJbV4kMjzWXwgV3bBNEAP9X
GXdsZTMNz0ZwKd7i520VJAn1KMLj4m2jamVjQLz9hF/aQguhU+82dgQrpM++iAhd
j+/mjhZBwI9o8bcvxE7CKsYzwhGg8JVWLiNVtkFou2W/9aOL0eRW+riVFMUnYnwE
oda7x8kpnQtGr7d+zn0g+nQAUYrifFh1KoQMAbgfV3oktGuFPBS0u2iIvTDl0yi9
GertlttGZPVUKdcFOEHg1t+qqkhrFbl70x9MaCZbbjFkhOQMIM2RH4nx5DkCAwEA
AaAAMA0GCSqGSIb3DQEBCwUAA4IBAQAmMcVEk8nvN0m0eNB6RLLblednP44LYepA
/12bWYc7ydZEVD2WQNK7qy6iShrNA1O6SboGHooEV0F/0Zb+TXz8b0gsgRfP/xcp
J2rjExj38J9pd5nc10yvT8wGSHH/BAaOQ2AmHWF01dnUjCi/pmH5+VFaFZsapkrq
FKEYZ2X5isQ9x/hPWTivdEVzFHiUI0l/tzBpsQb2qE9CyRtCTB5Ir2FB+4dICwkr
dLRLy13y1JZ6RE0wCnUzoq/dJC/Rf8UgkiDFv9zHFD3RrH3GqaU0h53BKnjmqEqZ
T2d+vMwyzQKefaUBuj1xOtO2ffhc22BMmuuiqumz8hSojw5WU7Xn
-----END CERTIFICATE REQUEST-----`;

describe("extractCertificateRequestFromCSR domain components", () => {
  it("should read a chain encoded root first, as Windows, Active Directory and Intune send it", () => {
    expect(extractCertificateRequestFromCSR(WINDOWS_ORDER_CSR).domainComponents).toEqual(["corp", "example", "com"]);
  });

  it("should read a chain encoded after the common name as the chain those bytes denote", () => {
    expect(extractCertificateRequestFromCSR(FORWARD_ORDER_CSR).domainComponents).toEqual(["com", "example", "corp"]);
  });

  it("should read a chain with no other subject attribute as encoded root first", () => {
    expect(extractCertificateRequestFromCSR(DOMAIN_COMPONENTS_ONLY_CSR).domainComponents).toEqual([
      "corp",
      "example",
      "com"
    ]);
  });

  it("should leave domain components unset when the CSR carries none", () => {
    const request = extractCertificateRequestFromCSR(NO_DOMAIN_COMPONENT_CSR);
    expect(request.domainComponents).toBeUndefined();
    expect(request.commonName).toBe("host");
    expect(request.organization).toBe("Acme");
  });
});

describe("extractCertificateRequestFromCSR custom extensions", () => {
  const SCT_LIST_OID = "1.3.6.1.4.1.11129.2.4.2";
  const CUSTOM_OID = "1.3.6.1.4.1.99999.7.1";

  const buildCsr = async (extensions: x509.Extension[]) => {
    const keys = await crypto.subtle.generateKey(
      { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
      true,
      ["sign", "verify"]
    );

    const csr = await x509.Pkcs10CertificateRequestGenerator.create({
      name: "CN=host",
      keys,
      signingAlgorithm: { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      extensions
    });

    return csr.toString("pem");
  };

  // openssl x509 -x509toreq copies the issuer's own extensions into the request.
  it("does not request an issuer-generated extension a certificate-derived CSR carried over", async () => {
    const csr = await buildCsr([
      new x509.Extension(SCT_LIST_OID, false, Buffer.from([0x04, 0x02, 0x00, 0x42])),
      new x509.Extension(CUSTOM_OID, false, Buffer.from([0x0c, 0x03, 0x6f, 0x70, 0x73]))
    ]);

    expect(extractCertificateRequestFromCSR(csr).customExtensions?.map((entry) => entry.oid)).toEqual([CUSTOM_OID]);
  });

  it("reads the KDC authentication EKU and application policies from a domain controller CSR", async () => {
    const applicationPoliciesOid = CUSTOM_EXTENSION_PRESET_OIDS.MS_APPLICATION_POLICIES;
    const csr = await buildCsr([
      new x509.ExtendedKeyUsageExtension(["1.3.6.1.5.2.3.5", "1.3.6.1.4.1.311.20.2.2", "1.3.6.1.5.5.7.3.1"]),
      new x509.Extension(applicationPoliciesOid, false, Buffer.from("300c300a06082b06010505070301", "hex"))
    ]);

    const request = extractCertificateRequestFromCSR(csr);

    expect(request.extendedKeyUsages).toEqual([
      CertExtendedKeyUsageType.KDC_AUTH,
      CertExtendedKeyUsageType.SMART_CARD_LOGON,
      CertExtendedKeyUsageType.SERVER_AUTH
    ]);
    expect(request.customExtensions).toEqual([
      { oid: applicationPoliciesOid, value: "1.3.6.1.5.5.7.3.1", critical: false }
    ]);
  });

  it.each([
    ["an empty list", "3000"],
    [
      "a policy qualifier",
      "3033303106082b060105050703013025302306082b06010505070201161768747470733a2f2f6578616d706c652e636f6d2f637073"
    ]
  ])("refuses a CSR whose application policies hold %s", async (_case, derHex) => {
    const csr = await buildCsr([
      new x509.Extension(CUSTOM_EXTENSION_PRESET_OIDS.MS_APPLICATION_POLICIES, false, Buffer.from(derHex, "hex"))
    ]);

    expect(() => extractCertificateRequestFromCSR(csr)).toThrow(BadRequestError);
  });
});

describe("assertCsrMatchesCertificate", () => {
  const ALG = { name: "ECDSA", namedCurve: "P-256", hash: "SHA-256" };

  const generateKeys = () => crypto.subtle.generateKey(ALG, true, ["sign", "verify"]);

  const sanExtension = (names: string[]) =>
    names.length
      ? [new x509.SubjectAlternativeNameExtension(names.map((value) => ({ type: "dns" as const, value })))]
      : [];

  const buildCsr = async (keys: CryptoKeyPair, altNames: string[] = []) =>
    x509.Pkcs10CertificateRequestGenerator.create({
      name: "CN=web.example.com",
      keys,
      signingAlgorithm: ALG,
      extensions: sanExtension(altNames)
    });

  const buildCertificate = async (keys: CryptoKeyPair, altNames: string[] = []) =>
    x509.X509CertificateGenerator.createSelfSigned({
      serialNumber: "01",
      name: "CN=web.example.com",
      notBefore: new Date("2026-01-01"),
      notAfter: new Date("2027-01-01"),
      keys,
      signingAlgorithm: ALG,
      extensions: sanExtension(altNames)
    });

  it("accepts a CSR generated from the certificate's private key", async () => {
    const keys = await generateKeys();
    const [csr, certificate] = await Promise.all([buildCsr(keys), buildCertificate(keys)]);

    await expect(assertCsrMatchesCertificate(csr.toString("pem"), certificate)).resolves.toBeUndefined();
  });

  it("refuses a CSR generated from a different key", async () => {
    const [certificateKeys, otherKeys] = await Promise.all([generateKeys(), generateKeys()]);
    const [csr, certificate] = await Promise.all([buildCsr(otherKeys), buildCertificate(certificateKeys)]);

    await expect(assertCsrMatchesCertificate(csr.toString("pem"), certificate)).rejects.toThrow(
      /generated from a different key than the certificate/
    );
  });

  it("refuses a CSR whose signature does not verify", async () => {
    const keys = await generateKeys();
    const [csr, certificate] = await Promise.all([buildCsr(keys), buildCertificate(keys)]);
    const tampered = new Uint8Array(csr.rawData.slice(0));
    tampered[tampered.length - 1] = 255 - tampered[tampered.length - 1];
    const tamperedPem = new x509.Pkcs10CertificateRequest(tampered.buffer).toString("pem");

    await expect(assertCsrMatchesCertificate(tamperedPem, certificate)).rejects.toThrow(
      /signature doesn't verify against its public key/
    );
  });

  it("refuses a CSR naming something the certificate doesn't", async () => {
    const keys = await generateKeys();
    const [csr, certificate] = await Promise.all([buildCsr(keys, ["admin.example.com"]), buildCertificate(keys)]);

    await expect(assertCsrMatchesCertificate(csr.toString("pem"), certificate)).rejects.toThrow(
      /includes 'admin.example.com', which the certificate doesn't/
    );
  });

  it("accepts a CSR when the CA added names to the certificate at issuance", async () => {
    const keys = await generateKeys();
    const [csr, certificate] = await Promise.all([
      buildCsr(keys),
      buildCertificate(keys, ["web.example.com", "www.example.com"])
    ]);

    await expect(assertCsrMatchesCertificate(csr.toString("pem"), certificate)).resolves.toBeUndefined();
  });

  it("refuses text that is not a CSR", async () => {
    const certificate = await buildCertificate(await generateKeys());

    await expect(assertCsrMatchesCertificate("not a csr", certificate)).rejects.toThrow(/could not be parsed/);
  });

  it("refuses a composite CSR whose signature algorithm carries parameters", async ({ skip }) => {
    if (!(await verifyPqcOpenSSLAvailability())) skip();
    await initializePqcSupport();
    x509.cryptoProvider.set(getPqcCrypto());
    try {
      const alg = { name: CertKeyAlgorithm.MLDSA44_ECDSA_P256_SHA256 };
      const keys = (await getPqcCrypto().subtle.generateKey(alg, true, ["sign", "verify"])) as CryptoKeyPair;
      const csr = await x509.Pkcs10CertificateRequestGenerator.create({
        name: "CN=composite.example.com",
        keys,
        signingAlgorithm: alg
      });
      const certificate = await x509.X509CertificateGenerator.createSelfSigned({
        serialNumber: "01",
        name: "CN=composite.example.com",
        notBefore: new Date("2026-01-01"),
        notAfter: new Date("2027-01-01"),
        keys,
        signingAlgorithm: alg
      });
      const asn = AsnConvert.parse(csr.rawData, CertificationRequest);
      asn.signatureAlgorithm = new AlgorithmIdentifier({
        algorithm: COMPOSITE_COMBINATIONS["MLDSA44-ECDSA-P256-SHA256"].oid,
        parameters: new Uint8Array([0x05, 0x00]).buffer
      });
      const pemWithNullParams = new x509.Pkcs10CertificateRequest(AsnConvert.serialize(asn)).toString("pem");

      await expect(assertCsrMatchesCertificate(pemWithNullParams, certificate)).rejects.toThrow(/parameters/);
    } finally {
      x509.cryptoProvider.set(webcrypto as unknown as Crypto);
    }
  });

  it("tells whether a certificate carries the request's key, held as a private key or as a CSR", async () => {
    const [keys, otherKeys] = await Promise.all([generateKeys(), generateKeys()]);
    const [csr, otherCsr, certificate] = await Promise.all([
      buildCsr(keys),
      buildCsr(otherKeys),
      buildCertificate(keys)
    ]);
    const toPem = (pair: CryptoKeyPair) =>
      KeyObject.from(pair.privateKey).export({ format: "pem", type: "pkcs8" }) as string;

    expect(isRequestKeyOfCertificate({ privateKeyPem: toPem(keys), csrPem: "" }, certificate)).toBe(true);
    expect(isRequestKeyOfCertificate({ privateKeyPem: toPem(otherKeys), csrPem: "" }, certificate)).toBe(false);
    expect(isRequestKeyOfCertificate({ csrPem: csr.toString("pem") }, certificate)).toBe(true);
    expect(isRequestKeyOfCertificate({ csrPem: otherCsr.toString("pem") }, certificate)).toBe(false);
  });
});

describe("extractSubjectAltNames", () => {
  it("keeps a compressed IPv6 address as an IP and a comma inside a URI", () => {
    const extension = new x509.SubjectAlternativeNameExtension([
      { type: "ip", value: "::1" },
      { type: "url", value: "https://app.example.com/a,b" },
      { type: "dns", value: "app.example.com" }
    ]);

    expect(extractSubjectAltNames(extension.value)).toEqual([
      { type: CertSubjectAlternativeNameType.IP_ADDRESS, value: "::1" },
      { type: CertSubjectAlternativeNameType.URI, value: "https://app.example.com/a,b" },
      { type: CertSubjectAlternativeNameType.DNS_NAME, value: "app.example.com" }
    ]);
  });
});

describe("extractCsrEncodedNames", () => {
  const ALG = keyAlgorithmToAlgCfg(CertKeyAlgorithm.ECDSA_P256);

  const buildCsr = async (name: x509.Name, altNames: x509.JsonGeneralName[] = []) =>
    (
      await x509.Pkcs10CertificateRequestGenerator.create({
        name,
        keys: await crypto.subtle.generateKey(ALG, true, ["sign", "verify"]),
        signingAlgorithm: ALG,
        extensions: altNames.length ? [new x509.SubjectAlternativeNameExtension(altNames)] : []
      })
    ).toString("pem");

  it("returns every subject value and each SAN under its encoded and inferred types", async () => {
    const csr = await buildCsr(
      new x509.Name([
        { "2.5.4.3": [{ utf8String: "api.example.com" }] },
        { "2.5.4.3": [{ utf8String: "admin.example.com" }] },
        { "2.5.4.11": [{ utf8String: "Ops" }] }
      ]),
      [
        { type: TAltNameType.DNS, value: "10.0.0.1" },
        { type: TAltNameType.DNS, value: "web.example.com" }
      ]
    );

    expect(extractCsrEncodedNames(csr)).toEqual({
      subjectAttributes: [
        { type: CertSubjectAttributeType.COMMON_NAME, value: "api.example.com" },
        { type: CertSubjectAttributeType.COMMON_NAME, value: "admin.example.com" },
        { type: CertSubjectAttributeType.ORGANIZATIONAL_UNIT, value: "Ops" }
      ],
      subjectAlternativeNames: [
        { type: CertSubjectAlternativeNameType.DNS_NAME, value: "10.0.0.1" },
        { type: CertSubjectAlternativeNameType.IP_ADDRESS, value: "10.0.0.1" },
        { type: CertSubjectAlternativeNameType.DNS_NAME, value: "web.example.com" }
      ]
    });
  });

  it("refuses a non-ASCII domain component, naming its punycode form", async () => {
    const csr = await buildCsr(
      new x509.Name([
        { "0.9.2342.19200300.100.1.25": [{ utf8String: "bücher" }] },
        { "2.5.4.3": [{ utf8String: "host" }] }
      ])
    );

    expect(() => extractCsrEncodedNames(csr)).toThrow(/'bücher' \(use 'xn--bcher-kva'\)/);
  });
});

describe("generateLeafKeypairAndCsr", () => {
  it("encodes each SAN under its own type", async () => {
    const { csrPem } = await generateLeafKeypairAndCsr({
      subjectName: new x509.Name([{ "2.5.4.3": [{ utf8String: "api.example.com" }] }]),
      algorithm: keyAlgorithmToAlgCfg(CertKeyAlgorithm.ECDSA_P256),
      altNames: [
        { type: CertSubjectAlternativeNameType.DNS_NAME, value: "api.example.com" },
        { type: CertSubjectAlternativeNameType.IP_ADDRESS, value: "10.0.0.1" },
        { type: CertSubjectAlternativeNameType.EMAIL, value: "ops@example.com" },
        { type: CertSubjectAlternativeNameType.URI, value: "spiffe://example.com/api" }
      ]
    });
    const sanExtension = new x509.Pkcs10CertificateRequest(csrPem).extensions.find(
      (extension) => extension.type === id_ce_subjectAltName
    );

    expect(
      new x509.GeneralNames(sanExtension!.value).items.map((name) => ({ type: name.type, value: name.value }))
    ).toEqual([
      { type: TAltNameType.DNS, value: "api.example.com" },
      { type: TAltNameType.IP, value: "10.0.0.1" },
      { type: TAltNameType.EMAIL, value: "ops@example.com" },
      { type: TAltNameType.URL, value: "spiffe://example.com/api" }
    ]);
  });

  it("refuses a non-ASCII DNS SAN instead of writing its low bytes", async () => {
    await expect(
      generateLeafKeypairAndCsr({
        subjectName: new x509.Name([{ "2.5.4.3": [{ utf8String: "host" }] }]),
        algorithm: keyAlgorithmToAlgCfg(CertKeyAlgorithm.ECDSA_P256),
        altNames: [{ type: CertSubjectAlternativeNameType.DNS_NAME, value: "Ī.example.com" }]
      })
    ).rejects.toThrow(BadRequestError);
  });
});

describe("composite CSRs", () => {
  const ALG = { name: CertKeyAlgorithm.MLDSA65_ECDSA_P256_SHA512 };

  let isPqcOpensslAvailable = false;

  beforeAll(async () => {
    await initializePqcSupport();
    isPqcOpensslAvailable = await verifyPqcOpenSSLAvailability();
  });

  afterAll(() => {
    x509.cryptoProvider.set(webcrypto as unknown as Crypto);
  });

  const generateKeys = () => getPqcCrypto().subtle.generateKey(ALG, true, ["sign", "verify"]) as Promise<CryptoKeyPair>;

  const buildCsr = (keys: CryptoKeyPair) =>
    x509.Pkcs10CertificateRequestGenerator.create({ name: "CN=web.example.com", keys, signingAlgorithm: ALG });

  it("names the key and the signature by their combination", async ({ skip }) => {
    if (!isPqcOpensslAvailable) skip();
    const csr = await buildCsr(await generateKeys());

    expect(extractAlgorithmsFromCSR(csr.toString("pem"))).toEqual({
      keyAlgorithm: CertKeyAlgorithm.MLDSA65_ECDSA_P256_SHA512,
      signatureAlgorithm: CertSignatureAlgorithm.MLDSA65_ECDSA_P256_SHA512
    });
  });

  it("is issuable only by a composite CA and only with an intact signature", async ({ skip }) => {
    if (!isPqcOpensslAvailable) skip();
    const csr = await buildCsr(await generateKeys());
    const damaged = new Uint8Array(csr.rawData.slice(0));
    damaged[damaged.length - 1] = 255 - damaged[damaged.length - 1];
    const compositeCa = { caName: "composite-ca", caKeyAlgorithm: CertKeyAlgorithm.MLDSA87_ECDSA_P384_SHA512 };

    await expect(assertCsrKeyIssuable({ ...compositeCa, csr })).resolves.toBeUndefined();
    await expect(
      assertCsrKeyIssuable({ ...compositeCa, csr: new x509.Pkcs10CertificateRequest(damaged.buffer) })
    ).rejects.toThrow("signature doesn't verify against its public key");
    await expect(
      assertCsrKeyIssuable({ caName: "ec-ca", caKeyAlgorithm: CertKeyAlgorithm.ECDSA_P384, csr })
    ).rejects.toThrow("Only a composite certificate authority");
  });

  it.for([
    ["key", "subjectPKInfo"],
    ["signature", "signature"]
  ])("refuses a CSR whose composite %s algorithm carries parameters", async ([, field], { skip }) => {
    if (!isPqcOpensslAvailable) skip();
    const csr = await buildCsr(await generateKeys());
    const withParameters = AsnConvert.parse(csr.rawData, CertificationRequest);
    const algorithm =
      field === "subjectPKInfo"
        ? withParameters.certificationRequestInfo.subjectPKInfo.algorithm
        : withParameters.signatureAlgorithm;
    algorithm.parameters = new Uint8Array([5, 0]).buffer;

    await expect(
      assertCsrKeyIssuable({
        caName: "composite-ca",
        caKeyAlgorithm: CertKeyAlgorithm.MLDSA87_ECDSA_P384_SHA512,
        csr: new x509.Pkcs10CertificateRequest(AsnConvert.serialize(withParameters))
      })
    ).rejects.toThrow("which composite algorithms don't allow");
  });

  it("refuses a CSR whose signature algorithm is a different composite than its key", async ({ skip }) => {
    if (!isPqcOpensslAvailable) skip();
    const csr = await buildCsr(await generateKeys());
    const relabelled = AsnConvert.parse(csr.rawData, CertificationRequest);
    relabelled.signatureAlgorithm.algorithm = COMPOSITE_COMBINATIONS[CertKeyAlgorithm.MLDSA87_ECDSA_P384_SHA512].oid;

    await expect(
      assertCsrKeyIssuable({
        caName: "composite-ca",
        caKeyAlgorithm: CertKeyAlgorithm.MLDSA87_ECDSA_P384_SHA512,
        csr: new x509.Pkcs10CertificateRequest(AsnConvert.serialize(relabelled))
      })
    ).rejects.toThrow("has a MLDSA65-ECDSA-P256-SHA512 public key but is signed with MLDSA87-ECDSA-P384-SHA512");
  });
});
