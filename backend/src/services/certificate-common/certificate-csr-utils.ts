import { CertificationRequest } from "@peculiar/asn1-csr";
import { AsnConvert } from "@peculiar/asn1-schema";
import * as x509 from "@peculiar/x509";

import { keyAlgorithmToAlgCfg } from "@app/lib/certificates/x509-fns";
import { crypto } from "@app/lib/crypto/cryptography";
import {
  COMPOSITE_COMBINATIONS,
  isCompositeAlgorithm,
  isPqcAlgorithm,
  pqcOidToName,
  resolveSpkiPqcAlgorithm
} from "@app/lib/crypto/pqc";
import { BadRequestError } from "@app/lib/errors";
import type { TAltNameEntry } from "@app/services/certificate-common/certificate-constants";

import { createDistinguishedName, extractDnParts } from "../certificate-authority/certificate-authority-fns";
import { validateAndMapAltNameType } from "../certificate-authority/certificate-authority-validators";
import {
  TCertificateRequest,
  TEncodedRequestNames,
  TSingleValuedSubjectAttributeType
} from "../certificate-policy/certificate-policy-types";
import {
  CertExtendedKeyUsageOIDToName,
  CertKeyAlgorithm,
  CertKeyUsage,
  CertSignatureAlgorithm,
  mapLegacyAltNameType,
  TAltNameMapping,
  TAltNameType,
  toAltNameMappings
} from "../certificate/certificate-types";
import {
  CertSubjectAttributeType,
  CUSTOM_EXTENSION_PRESET_OIDS,
  GENERAL_NAME_TYPES_WITH_OTHER_NAME,
  mapLegacyExtendedKeyUsageToStandard,
  mapLegacyKeyUsageToStandard,
  SUPPORTED_GENERAL_NAME_TYPES
} from "./certificate-constants";
import { invalidCsrAltNameError } from "./certificate-errors";
import {
  appendCustomExtensions,
  describeCustomExtensionValue,
  isIssuerGeneratedExtensionOid,
  isReservedExtensionOid,
  TIssuedCustomExtension
} from "./certificate-extension-fns";
import { assertCsrNamesAreAscii } from "./certificate-idn-fns";
import { assertCompositeAlgorithmAvailable, assertKeyIssuable } from "./certificate-utils";

/**
 * Extracts certificate request data from a CSR string
 * @param csr - The CSR in PEM format
 * @returns TCertificateRequest object with parsed CSR data
 *
 * Note: Only includes keys for fields that are actually present in the CSR.
 * This allows applyProfileDefaults to correctly apply defaults for missing fields
 * (e.g., ACME clients like CertBot often omit CN, putting domain only in SAN).
 */
export const parseCsr = (csr: string): x509.Pkcs10CertificateRequest => {
  try {
    return new x509.Pkcs10CertificateRequest(csr);
  } catch {
    throw new BadRequestError({
      message: "The certificate signing request could not be parsed. Supply a PEM-encoded PKCS#10 request."
    });
  }
};

const SUBJECT_ALT_NAME_OID = "2.5.29.17";

const normalizeName = (name: string) => name.trim().toLowerCase();

const namesIn = (subject: x509.X509Certificate | x509.Pkcs10CertificateRequest): string[] => {
  const commonNames = subject.subjectName.getField("CN");
  const sanExtension = subject.extensions.find((extension) => extension.type === SUBJECT_ALT_NAME_OID);
  const altNames = sanExtension ? new x509.GeneralNames(sanExtension.value).items.map((item) => item.value) : [];
  return [...commonNames, ...altNames].filter((name) => name.trim().length > 0);
};

export const resolvePublicKeyAlgorithmName = (publicKey: x509.PublicKey): string =>
  resolveSpkiPqcAlgorithm(publicKey.rawData) ?? pqcOidToName(publicKey.algorithm.name) ?? publicKey.algorithm.name;

const toCanonicalSpki = (publicKey: x509.PublicKey) =>
  isPqcAlgorithm(resolvePublicKeyAlgorithmName(publicKey))
    ? Buffer.from(publicKey.rawData)
    : crypto.nativeCrypto
        .createPublicKey({ key: Buffer.from(publicKey.rawData), format: "der", type: "spki" })
        .export({ format: "der", type: "spki" });

export const isCsrKeyOfCertificate = (csr: x509.Pkcs10CertificateRequest, certificate: x509.X509Certificate) => {
  try {
    return toCanonicalSpki(csr.publicKey).equals(toCanonicalSpki(certificate.publicKey));
  } catch {
    return false;
  }
};

export const assertCompositeCsrSignature = async (csr: x509.Pkcs10CertificateRequest): Promise<boolean> => {
  const csrKeyAlgorithm = resolvePublicKeyAlgorithmName(csr.publicKey);
  assertCompositeAlgorithmAvailable(csrKeyAlgorithm);
  if (isCompositeAlgorithm(csrKeyAlgorithm)) {
    const { certificationRequestInfo, signatureAlgorithm } = AsnConvert.parse(csr.rawData, CertificationRequest);
    if (
      [certificationRequestInfo.subjectPKInfo.algorithm, signatureAlgorithm].some(
        ({ parameters }) => parameters !== undefined
      )
    ) {
      throw new BadRequestError({
        message: `The certificate signing request's ${csrKeyAlgorithm} key or signature algorithm has parameters, which composite algorithms don't allow. Generate the CSR with a tool that supports RFC 10073 composite keys.`
      });
    }
    const csrSignatureAlgorithm = pqcOidToName(signatureAlgorithm.algorithm) ?? csr.signatureAlgorithm.name;
    if (csrSignatureAlgorithm !== csrKeyAlgorithm) {
      throw new BadRequestError({
        message: `The certificate signing request has a ${csrKeyAlgorithm} public key but is signed with ${csrSignatureAlgorithm}. A composite key must sign its own request with the same algorithm. Supply the CSR exactly as it was generated.`
      });
    }
    if (!(await csr.verify().catch(() => false))) {
      throw new BadRequestError({
        message: `The certificate signing request's ${csrKeyAlgorithm} signature doesn't verify against its public key. Supply the CSR exactly as it was generated.`
      });
    }
    return true;
  }
  return false;
};

const isPrivateKeyOfCertificate = (privateKeyPem: string, certificate: x509.X509Certificate) => {
  try {
    return new crypto.nativeCrypto.X509Certificate(Buffer.from(certificate.rawData)).checkPrivateKey(
      crypto.nativeCrypto.createPrivateKey(privateKeyPem)
    );
  } catch {
    return false;
  }
};

export const isRequestKeyOfCertificate = (
  { privateKeyPem, csrPem }: { privateKeyPem?: string; csrPem: string },
  certificate: x509.X509Certificate
) =>
  privateKeyPem
    ? isPrivateKeyOfCertificate(privateKeyPem, certificate)
    : isCsrKeyOfCertificate(new x509.Pkcs10CertificateRequest(csrPem), certificate);

// Renewal resubmits a stored CSR as "reuse the existing key pair", so it must be signed by, and carry
// the public key of, the certificate it is stored against.
export const assertCsrMatchesCertificate = async (csrPem: string, certificate: x509.X509Certificate) => {
  const csr = parseCsr(csrPem);
  const isCompositeSignatureVerified = await assertCompositeCsrSignature(csr);

  const isSignatureValid = isCompositeSignatureVerified || (await csr.verify().catch(() => false));
  if (!isSignatureValid) {
    throw new BadRequestError({
      message:
        "The certificate signing request's signature doesn't verify against its public key. Supply the CSR exactly as it was generated."
    });
  }

  if (!isCsrKeyOfCertificate(csr, certificate)) {
    throw new BadRequestError({
      message:
        "The certificate signing request was generated from a different key than the certificate. Supply the CSR the certificate was issued from, or one generated from the same private key."
    });
  }

  // CAs that issue from the CSR's own names (internal CA without a SAN override, ADCS, ACME) would
  // otherwise put names on a renewal that no policy check saw. A CA adding names at issuance is
  // fine, so the CSR only has to stay within the certificate's names, not match them exactly.
  const certificateNames = new Set(namesIn(certificate).map(normalizeName));
  const unknownNames = namesIn(csr).filter((name) => !certificateNames.has(normalizeName(name)));
  if (unknownNames.length > 0) {
    throw new BadRequestError({
      message: `The certificate signing request includes ${unknownNames.map((name) => `'${name}'`).join(", ")}, which the certificate doesn't. Supply the CSR the certificate was issued from.`
    });
  }
};

export const assertCsrKeyIssuable = async ({
  caName,
  caKeyAlgorithm,
  csr,
  keyUsages,
  hideCaName
}: {
  caName?: string;
  caKeyAlgorithm: string | null | undefined;
  csr: x509.Pkcs10CertificateRequest;
  keyUsages?: string[];
  hideCaName?: boolean;
}) => {
  assertKeyIssuable({
    caName,
    caKeyAlgorithm,
    keyAlgorithm: resolvePublicKeyAlgorithmName(csr.publicKey),
    keyUsages,
    hideCaName
  });
  await assertCompositeCsrSignature(csr);
};

const decodeSupportedGeneralNames = (sanExtensionValue: BufferSource) =>
  new x509.GeneralNames(sanExtensionValue).items.filter((name) => SUPPORTED_GENERAL_NAME_TYPES.has(name.type));

// The type Infisical has always given a SAN: inferred from its value, except UPNs, which keep theirs.
const inferAltName = (name: x509.GeneralName): TAltNameMapping | null =>
  GENERAL_NAME_TYPES_WITH_OTHER_NAME.has(name.type)
    ? { type: name.type as TAltNameType, value: name.value }
    : validateAndMapAltNameType(name.value);

export const extractSubjectAltNames = (
  sanExtensionValue: BufferSource
): NonNullable<TCertificateRequest["subjectAlternativeNames"]> =>
  decodeSupportedGeneralNames(sanExtensionValue)
    .map((name): TAltNameMapping => {
      const altName = inferAltName(name);
      if (!altName) {
        throw invalidCsrAltNameError(name.value);
      }
      return altName;
    })
    .map((altName) => ({ type: mapLegacyAltNameType(altName.type), value: altName.value }));

const SUBJECT_ATTRIBUTE_FIELDS: Array<[TSingleValuedSubjectAttributeType, string]> = [
  [CertSubjectAttributeType.COMMON_NAME, "CN"],
  [CertSubjectAttributeType.ORGANIZATION, "O"],
  [CertSubjectAttributeType.ORGANIZATIONAL_UNIT, "OU"],
  [CertSubjectAttributeType.COUNTRY, "C"],
  [CertSubjectAttributeType.STATE, "ST"],
  [CertSubjectAttributeType.LOCALITY, "L"]
];

/**
 * Every subject value and SAN a certificate or CSR encodes, for the policy to check alongside the
 * request built from it (which keeps only the last value of each attribute and infers SAN types).
 * A SAN whose encoded type differs from its inferred one is listed under both.
 */
export const extractEncodedNames = (
  source: x509.X509Certificate | x509.Pkcs10CertificateRequest
): TEncodedRequestNames => {
  const sanExtension = source.extensions.find((extension) => extension.type === SUBJECT_ALT_NAME_OID);
  return {
    subjectAttributes: SUBJECT_ATTRIBUTE_FIELDS.flatMap(([type, field]) =>
      source.subjectName.getField(field).map((value) => ({ type, value }))
    ),
    subjectAlternativeNames: sanExtension
      ? decodeSupportedGeneralNames(sanExtension.value).flatMap((name) => {
          const encodedType = mapLegacyAltNameType(name.type as TAltNameType);
          const inferredType = mapLegacyAltNameType(inferAltName(name)?.type ?? (name.type as TAltNameType));
          return [
            { type: encodedType, value: name.value },
            ...(inferredType !== encodedType ? [{ type: inferredType, value: name.value }] : [])
          ];
        })
      : []
  };
};

/**
 * extractEncodedNames for a caller's CSR. Refuses non-ASCII domain names, which Infisical can't
 * convert in a signed request.
 */
export const extractCsrEncodedNames = (csr: string): TEncodedRequestNames => {
  const csrObj = parseCsr(csr);
  const names = extractEncodedNames(csrObj);
  assertCsrNamesAreAscii({
    subjectAlternativeNames: names.subjectAlternativeNames,
    domainComponents: extractDnParts(csrObj.subjectName).domainComponents ?? []
  });
  return names;
};

export const extractCertificateRequestFromCSR = (csr: string): TCertificateRequest => {
  const csrObj = parseCsr(csr);
  const subject = extractDnParts(csrObj.subjectName);

  // Only include keys for fields that have values, so applyProfileDefaults
  // can distinguish "absent" (use default) from "explicitly set".
  const certificateRequest: TCertificateRequest = {};
  if (subject.commonName) certificateRequest.commonName = subject.commonName;
  if (subject.domainComponents?.length) certificateRequest.domainComponents = subject.domainComponents;
  if (subject.organization) certificateRequest.organization = subject.organization;
  if (subject.ou) certificateRequest.organizationalUnit = subject.ou;
  if (subject.locality) certificateRequest.locality = subject.locality;
  if (subject.province) certificateRequest.state = subject.province;
  if (subject.country) certificateRequest.country = subject.country;

  const csrKeyUsageExtension = csrObj.getExtension("2.5.29.15") as x509.KeyUsagesExtension;
  if (csrKeyUsageExtension) {
    const csrKeyUsages = Object.values(CertKeyUsage).filter(
      // eslint-disable-next-line no-bitwise
      (keyUsage) => (x509.KeyUsageFlags[keyUsage] & csrKeyUsageExtension.usages) !== 0
    );
    const mapped = csrKeyUsages.map(mapLegacyKeyUsageToStandard);
    if (mapped.length > 0) {
      certificateRequest.keyUsages = mapped;
    }
  }

  const csrExtendedKeyUsageExtension = csrObj.getExtension("2.5.29.37") as x509.ExtendedKeyUsageExtension;
  if (csrExtendedKeyUsageExtension) {
    const mapped = csrExtendedKeyUsageExtension.usages.map((ekuOid) => {
      const name = CertExtendedKeyUsageOIDToName[ekuOid as string];
      if (!name) {
        throw new BadRequestError({ message: `Unsupported extended key usage in CSR: ${ekuOid as string}` });
      }
      return mapLegacyExtendedKeyUsageToStandard(name);
    });
    if (mapped.length > 0) {
      certificateRequest.extendedKeyUsages = mapped;
    }
  }

  const sanExtension = csrObj.extensions.find((ext) => ext.type === "2.5.29.17");
  if (sanExtension) {
    certificateRequest.subjectAlternativeNames = extractSubjectAltNames(sanExtension.value);
  }

  const basicConstraintsExtension = csrObj.getExtension("2.5.29.19") as x509.BasicConstraintsExtension;
  if (basicConstraintsExtension) {
    const parsedPathLength = basicConstraintsExtension.pathLength;
    certificateRequest.basicConstraints = {
      isCA: basicConstraintsExtension.ca,
      pathLength: parsedPathLength !== undefined && parsedPathLength >= 0 ? parsedPathLength : undefined
    };
  }

  // openssl x509 -x509toreq copies the old issuer's extensions in. Asking a new CA to repeat them
  // gets the request rejected or produces a certificate that fails validation.
  const csrCustomExtensions = csrObj.extensions
    .filter((extension) => !isReservedExtensionOid(extension.type) && !isIssuerGeneratedExtensionOid(extension.type))
    .map((extension) => {
      const value = describeCustomExtensionValue(
        extension.type,
        Buffer.from(new Uint8Array(extension.value)).toString("base64")
      );
      if (value === null && extension.type === CUSTOM_EXTENSION_PRESET_OIDS.MS_APPLICATION_POLICIES) {
        throw new BadRequestError({
          message: `Custom extension '${extension.type}' (application policies) in the CSR cannot be read. It must list at least one object identifier, with no policy qualifiers.`
        });
      }
      return { oid: extension.type, value: value ?? undefined, critical: extension.critical };
    });

  if (csrCustomExtensions.length) {
    certificateRequest.customExtensions = csrCustomExtensions;
  }

  return certificateRequest;
};

export const buildSubjectOverrideForCsr = (
  csr: string,
  request: Pick<
    TCertificateRequest,
    "commonName" | "organization" | "organizationalUnit" | "country" | "state" | "locality" | "domainComponents"
  >
): x509.Name => {
  const csrSubject = extractDnParts(parseCsr(csr).subjectName);

  return createDistinguishedName({
    commonName: csrSubject.commonName ?? request.commonName,
    organization: csrSubject.organization ?? request.organization,
    ou: csrSubject.ou ?? request.organizationalUnit,
    country: csrSubject.country ?? request.country,
    province: csrSubject.province ?? request.state,
    locality: csrSubject.locality ?? request.locality,
    domainComponents: csrSubject.domainComponents ?? request.domainComponents
  });
};

/**
 * Extracts the key algorithm and signature algorithm from a CSR
 * @param csr - The CSR in PEM format
 * @returns Object containing keyAlgorithm and signatureAlgorithm
 */
export const extractAlgorithmsFromCSR = (csr: string) => {
  const csrObj = parseCsr(csr);

  // Extract key algorithm from public key
  const { publicKey } = csrObj;
  const publicKeyAlgorithmName = resolvePublicKeyAlgorithmName(publicKey);
  let keyAlgorithm: CertKeyAlgorithm;

  if (publicKeyAlgorithmName === "RSASSA-PKCS1-v1_5") {
    const rsaPublicKey = publicKey as unknown as { algorithm: { modulusLength: number } };
    const keySize = rsaPublicKey.algorithm.modulusLength;
    switch (keySize) {
      case 2048:
        keyAlgorithm = CertKeyAlgorithm.RSA_2048;
        break;
      case 3072:
        keyAlgorithm = CertKeyAlgorithm.RSA_3072;
        break;
      case 4096:
        keyAlgorithm = CertKeyAlgorithm.RSA_4096;
        break;
      default:
        throw new BadRequestError({
          message: `Unsupported RSA key size in CSR: ${keySize}. Supported: 2048, 3072, 4096`
        });
    }
  } else if (publicKeyAlgorithmName === "ECDSA") {
    const ecPublicKey = publicKey as unknown as { algorithm: { namedCurve: string } };
    const { namedCurve } = ecPublicKey.algorithm;
    switch (namedCurve) {
      case "P-256":
        keyAlgorithm = CertKeyAlgorithm.ECDSA_P256;
        break;
      case "P-384":
        keyAlgorithm = CertKeyAlgorithm.ECDSA_P384;
        break;
      case "P-521":
        keyAlgorithm = CertKeyAlgorithm.ECDSA_P521;
        break;
      default:
        throw new BadRequestError({
          message: `Unsupported ECDSA curve in CSR: ${namedCurve}. Supported: P-256, P-384, P-521`
        });
    }
  } else if (publicKeyAlgorithmName.startsWith("ML-DSA")) {
    switch (publicKeyAlgorithmName) {
      case "ML-DSA-44":
        keyAlgorithm = CertKeyAlgorithm.ML_DSA_44;
        break;
      case "ML-DSA-65":
        keyAlgorithm = CertKeyAlgorithm.ML_DSA_65;
        break;
      case "ML-DSA-87":
        keyAlgorithm = CertKeyAlgorithm.ML_DSA_87;
        break;
      default:
        throw new BadRequestError({
          message: `Unsupported ML-DSA variant in CSR: ${publicKeyAlgorithmName}. Supported: ML-DSA-44, ML-DSA-65, ML-DSA-87`
        });
    }
  } else if (publicKeyAlgorithmName.startsWith("SLH-DSA")) {
    switch (publicKeyAlgorithmName) {
      case "SLH-DSA-SHA2-128f":
        keyAlgorithm = CertKeyAlgorithm.SLH_DSA_SHA2_128F;
        break;
      case "SLH-DSA-SHA2-128s":
        keyAlgorithm = CertKeyAlgorithm.SLH_DSA_SHA2_128S;
        break;
      case "SLH-DSA-SHA2-192f":
        keyAlgorithm = CertKeyAlgorithm.SLH_DSA_SHA2_192F;
        break;
      case "SLH-DSA-SHA2-192s":
        keyAlgorithm = CertKeyAlgorithm.SLH_DSA_SHA2_192S;
        break;
      case "SLH-DSA-SHA2-256f":
        keyAlgorithm = CertKeyAlgorithm.SLH_DSA_SHA2_256F;
        break;
      case "SLH-DSA-SHA2-256s":
        keyAlgorithm = CertKeyAlgorithm.SLH_DSA_SHA2_256S;
        break;
      case "SLH-DSA-SHAKE-128f":
        keyAlgorithm = CertKeyAlgorithm.SLH_DSA_SHAKE_128F;
        break;
      case "SLH-DSA-SHAKE-128s":
        keyAlgorithm = CertKeyAlgorithm.SLH_DSA_SHAKE_128S;
        break;
      case "SLH-DSA-SHAKE-192f":
        keyAlgorithm = CertKeyAlgorithm.SLH_DSA_SHAKE_192F;
        break;
      case "SLH-DSA-SHAKE-192s":
        keyAlgorithm = CertKeyAlgorithm.SLH_DSA_SHAKE_192S;
        break;
      case "SLH-DSA-SHAKE-256f":
        keyAlgorithm = CertKeyAlgorithm.SLH_DSA_SHAKE_256F;
        break;
      case "SLH-DSA-SHAKE-256s":
        keyAlgorithm = CertKeyAlgorithm.SLH_DSA_SHAKE_256S;
        break;
      default:
        throw new BadRequestError({
          message: `Unsupported SLH-DSA variant in CSR: ${publicKeyAlgorithmName}. Supported: SLH-DSA-SHA2-128f/s, SLH-DSA-SHA2-192f/s, SLH-DSA-SHA2-256f/s, SLH-DSA-SHAKE-128f/s, SLH-DSA-SHAKE-192f/s, SLH-DSA-SHAKE-256f/s`
        });
    }
  } else if (isCompositeAlgorithm(publicKeyAlgorithmName)) {
    keyAlgorithm = publicKeyAlgorithmName;
  } else {
    throw new BadRequestError({
      message: `Unsupported key algorithm in CSR: ${publicKeyAlgorithmName}. Supported: RSASSA-PKCS1-v1_5, ECDSA, ML-DSA, SLH-DSA, composite ML-DSA`
    });
  }

  const signatureAlgorithm = pqcOidToName(csrObj.signatureAlgorithm.name) ?? csrObj.signatureAlgorithm.name;
  const hashName = (csrObj.signatureAlgorithm as unknown as { hash?: { name: string } }).hash?.name;

  let normalizedSignatureAlg: CertSignatureAlgorithm;

  if (signatureAlgorithm === "RSASSA-PKCS1-v1_5") {
    switch (hashName) {
      case "SHA-256":
        normalizedSignatureAlg = CertSignatureAlgorithm.RSA_SHA256;
        break;
      case "SHA-384":
        normalizedSignatureAlg = CertSignatureAlgorithm.RSA_SHA384;
        break;
      case "SHA-512":
        normalizedSignatureAlg = CertSignatureAlgorithm.RSA_SHA512;
        break;
      default:
        throw new BadRequestError({
          message: `Unsupported RSA hash algorithm in CSR: ${hashName}. Supported: SHA-256, SHA-384, SHA-512`
        });
    }
  } else if (signatureAlgorithm === "ECDSA") {
    switch (hashName) {
      case "SHA-256":
        normalizedSignatureAlg = CertSignatureAlgorithm.ECDSA_SHA256;
        break;
      case "SHA-384":
        normalizedSignatureAlg = CertSignatureAlgorithm.ECDSA_SHA384;
        break;
      case "SHA-512":
        normalizedSignatureAlg = CertSignatureAlgorithm.ECDSA_SHA512;
        break;
      default:
        throw new BadRequestError({
          message: `Unsupported ECDSA hash algorithm in CSR: ${hashName}. Supported: SHA-256, SHA-384, SHA-512`
        });
    }
  } else if (signatureAlgorithm.startsWith("ML-DSA")) {
    switch (signatureAlgorithm) {
      case "ML-DSA-44":
        normalizedSignatureAlg = CertSignatureAlgorithm.ML_DSA_44;
        break;
      case "ML-DSA-65":
        normalizedSignatureAlg = CertSignatureAlgorithm.ML_DSA_65;
        break;
      case "ML-DSA-87":
        normalizedSignatureAlg = CertSignatureAlgorithm.ML_DSA_87;
        break;
      default:
        throw new BadRequestError({
          message: `Unsupported ML-DSA variant in CSR: ${signatureAlgorithm}. Supported: ML-DSA-44, ML-DSA-65, ML-DSA-87`
        });
    }
  } else if (signatureAlgorithm.startsWith("SLH-DSA")) {
    switch (signatureAlgorithm) {
      case "SLH-DSA-SHA2-128f":
        normalizedSignatureAlg = CertSignatureAlgorithm.SLH_DSA_SHA2_128F;
        break;
      case "SLH-DSA-SHA2-128s":
        normalizedSignatureAlg = CertSignatureAlgorithm.SLH_DSA_SHA2_128S;
        break;
      case "SLH-DSA-SHA2-192f":
        normalizedSignatureAlg = CertSignatureAlgorithm.SLH_DSA_SHA2_192F;
        break;
      case "SLH-DSA-SHA2-192s":
        normalizedSignatureAlg = CertSignatureAlgorithm.SLH_DSA_SHA2_192S;
        break;
      case "SLH-DSA-SHA2-256f":
        normalizedSignatureAlg = CertSignatureAlgorithm.SLH_DSA_SHA2_256F;
        break;
      case "SLH-DSA-SHA2-256s":
        normalizedSignatureAlg = CertSignatureAlgorithm.SLH_DSA_SHA2_256S;
        break;
      case "SLH-DSA-SHAKE-128f":
        normalizedSignatureAlg = CertSignatureAlgorithm.SLH_DSA_SHAKE_128F;
        break;
      case "SLH-DSA-SHAKE-128s":
        normalizedSignatureAlg = CertSignatureAlgorithm.SLH_DSA_SHAKE_128S;
        break;
      case "SLH-DSA-SHAKE-192f":
        normalizedSignatureAlg = CertSignatureAlgorithm.SLH_DSA_SHAKE_192F;
        break;
      case "SLH-DSA-SHAKE-192s":
        normalizedSignatureAlg = CertSignatureAlgorithm.SLH_DSA_SHAKE_192S;
        break;
      case "SLH-DSA-SHAKE-256f":
        normalizedSignatureAlg = CertSignatureAlgorithm.SLH_DSA_SHAKE_256F;
        break;
      case "SLH-DSA-SHAKE-256s":
        normalizedSignatureAlg = CertSignatureAlgorithm.SLH_DSA_SHAKE_256S;
        break;
      default:
        throw new BadRequestError({
          message: `Unsupported SLH-DSA variant in CSR: ${signatureAlgorithm}. Supported: SLH-DSA-SHA2-128f/s, SLH-DSA-SHA2-192f/s, SLH-DSA-SHA2-256f/s, SLH-DSA-SHAKE-128f/s, SLH-DSA-SHAKE-192f/s, SLH-DSA-SHAKE-256f/s`
        });
    }
  } else if (isCompositeAlgorithm(signatureAlgorithm)) {
    normalizedSignatureAlg = COMPOSITE_COMBINATIONS[signatureAlgorithm].signatureAlgorithm;
  } else {
    throw new BadRequestError({
      message: `Unsupported signature algorithm in CSR: ${signatureAlgorithm}. Supported: RSASSA-PKCS1-v1_5, ECDSA, ML-DSA, SLH-DSA, composite ML-DSA`
    });
  }

  return {
    keyAlgorithm,
    signatureAlgorithm: normalizedSignatureAlg
  };
};

/**
 * Generates a leaf keypair and builds a PKCS#10 CSR for it. Callers pass the subject and the
 * WebCrypto algorithm config (from keyAlgorithmToAlgCfg); SANs are optional and keep their types.
 * Returns the private key (PKCS#8 PEM) plus the CSR in both PEM and base64-DER form.
 */
export const generateLeafKeypairAndCsr = async ({
  subjectName,
  algorithm,
  altNames = [],
  customExtensions = []
}: {
  subjectName: x509.Name;
  algorithm: ReturnType<typeof keyAlgorithmToAlgCfg>;
  altNames?: TAltNameEntry[];
  customExtensions?: TIssuedCustomExtension[];
}): Promise<{ privateKeyPem: string; csrPem: string; csrDerBase64: string }> => {
  const leafKeys = await crypto.nativeCrypto.subtle.generateKey(algorithm, true, ["sign", "verify"]);
  const skLeafObj = crypto.nativeCrypto.KeyObject.from(leafKeys.privateKey);
  const privateKeyPem = skLeafObj.export({ format: "pem", type: "pkcs8" }) as string;

  const csrExtensions: x509.Extension[] = [];
  if (altNames.length > 0) {
    csrExtensions.push(new x509.SubjectAlternativeNameExtension(toAltNameMappings(altNames), false));
  }
  appendCustomExtensions(csrExtensions, customExtensions);

  const csrObj = await x509.Pkcs10CertificateRequestGenerator.create({
    name: subjectName,
    keys: leafKeys,
    signingAlgorithm: algorithm,
    ...(csrExtensions.length > 0 && { extensions: csrExtensions })
  });

  return {
    privateKeyPem,
    csrPem: csrObj.toString("pem"),
    csrDerBase64: Buffer.from(new Uint8Array(csrObj.rawData)).toString("base64")
  };
};
