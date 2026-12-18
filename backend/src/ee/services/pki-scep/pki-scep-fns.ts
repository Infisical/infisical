import { AsnConvert } from "@peculiar/asn1-schema";
import { GeneralName, GeneralNames } from "@peculiar/asn1-x509";
import * as x509 from "@peculiar/x509";
import RE2 from "re2";

import { TKmsDataKeyService, TKmsKeyService } from "@app/domains/platform/kms-core/ce/module";
import { extractX509CertFromChain } from "@app/lib/certificates/extract-certificate";
import { crypto } from "@app/lib/crypto/cryptography";
import { isCompositeAlgorithm } from "@app/lib/crypto/pqc";
import { BadRequestError } from "@app/lib/errors";
import { asNonSharedBuffer } from "@app/lib/fn";
import type { TCaKeySourceServiceFactory } from "@app/services/certificate-authority/ca-key-source/ca-key-source-service";
import { TCaSigner } from "@app/services/certificate-authority/ca-signer";
import { TCertificateAuthorityCertDALFactory } from "@app/services/certificate-authority/certificate-authority-cert-dal";
import { TCertificateAuthorityDALFactory } from "@app/services/certificate-authority/certificate-authority-dal";
import { CaType } from "@app/services/certificate-authority/certificate-authority-enums";
import {
  getCaCertChain,
  getCaCertChains,
  getCaSigner
} from "@app/services/certificate-authority/certificate-authority-fns";
import { TCertificateAuthoritySecretDALFactory } from "@app/services/certificate-authority/certificate-authority-secret-dal";
import { SUPPORTED_GENERAL_NAME_TYPES } from "@app/services/certificate-common/certificate-constants";
import { TCertificateDALFactory } from "@app/services/certificate/certificate-dal";
import {
  containsCompositeCertificate,
  getSerialNumberSpellings,
  isCertChainValid
} from "@app/services/certificate/certificate-fns";
import { CertStatus } from "@app/services/certificate/certificate-types";

const RA_CERT_VALIDITY_YEARS = 10;

// PKCS#9 challengePassword attribute OID.
const CHALLENGE_PASSWORD_OID = "1.2.840.113549.1.9.7";

// @peculiar/x509 returns the challengePassword as a DER-encoded ASN.1 string; strip the tag and length
// prefix (short- and long-form) to recover the UTF-8 value.
export const decodeAsn1ChallengePasswordValue = (raw: ArrayBuffer | Uint8Array | string): string => {
  if (raw instanceof ArrayBuffer || raw instanceof Uint8Array) {
    const buf = Buffer.from(new Uint8Array(raw));
    let offset = 1; // skip the ASN.1 tag byte
    // eslint-disable-next-line no-bitwise
    if (buf[offset] & 0x80) {
      // Long-form length: the low 7 bits give the count of subsequent length bytes.
      // eslint-disable-next-line no-bitwise
      const numLenBytes = buf[offset] & 0x7f;
      offset += 1 + numLenBytes;
    } else {
      offset += 1;
    }
    return buf.subarray(offset).toString("utf-8");
  }
  if (typeof raw === "string") return raw;
  return String(raw);
};

export const extractScepChallengePassword = (csrObj: x509.Pkcs10CertificateRequest): string => {
  const challengeAttr = csrObj.attributes.find((attr) => attr.type === CHALLENGE_PASSWORD_OID);
  if (!challengeAttr?.values?.length) return "";
  return decodeAsn1ChallengePasswordValue(challengeAttr.values[0] as unknown as ArrayBuffer | Uint8Array | string);
};

const buildRaCertificate = async (
  slug: string,
  issuer?: { signer: TCaSigner; caCertificate: x509.X509Certificate }
): Promise<{
  privateKeyDer: ArrayBuffer;
  certificatePem: string;
  expiresAt: Date;
}> => {
  const keyPair = await crypto.nativeCrypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 4096,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256"
    },
    true,
    ["sign", "verify"]
  );

  const now = new Date();
  const notAfter = new Date(now);
  notAfter.setFullYear(notAfter.getFullYear() + RA_CERT_VALIDITY_YEARS);
  const serialNumber = crypto.randomBytes(16).toString("hex");
  const subjectName = `CN=Infisical SCEP RA - ${slug}`;

  let cert: x509.X509Certificate;
  if (issuer) {
    cert = await issuer.signer.createCertificate({
      serialNumber,
      subject: subjectName,
      issuer: issuer.caCertificate.subject,
      notBefore: now,
      notAfter,
      publicKey: keyPair.publicKey,
      extensions: [
        // eslint-disable-next-line no-bitwise
        new x509.KeyUsagesExtension(x509.KeyUsageFlags.digitalSignature | x509.KeyUsageFlags.keyEncipherment, true),
        new x509.BasicConstraintsExtension(false, undefined, true),
        await x509.AuthorityKeyIdentifierExtension.create(issuer.caCertificate, false),
        await x509.SubjectKeyIdentifierExtension.create(keyPair.publicKey)
      ]
    });
  } else {
    cert = await x509.X509CertificateGenerator.createSelfSigned({
      serialNumber,
      name: subjectName,
      notBefore: now,
      notAfter,
      signingAlgorithm: { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      keys: keyPair,
      extensions: [
        // eslint-disable-next-line no-bitwise
        new x509.KeyUsagesExtension(x509.KeyUsageFlags.digitalSignature | x509.KeyUsageFlags.keyEncipherment, true),
        new x509.BasicConstraintsExtension(false, undefined, true)
      ]
    });
  }

  const privateKeyDer = await crypto.nativeCrypto.subtle.exportKey("pkcs8", keyPair.privateKey);

  return {
    privateKeyDer,
    certificatePem: cert.toString("pem"),
    expiresAt: notAfter
  };
};

type TGenerateScepRaCertificateDeps = {
  certificateAuthorityDAL: Pick<TCertificateAuthorityDALFactory, "findById" | "findByIdWithAssociatedCa">;
  certificateAuthoritySecretDAL: Pick<TCertificateAuthoritySecretDALFactory, "findOne">;
  certificateAuthorityCertDAL: Pick<TCertificateAuthorityCertDALFactory, "find">;
  kmsDataKeyService: TKmsDataKeyService;
  kmsKeyService: TKmsKeyService;
  caKeySourceService: Pick<TCaKeySourceServiceFactory, "buildSigner">;
};

// Whether Infisical can CA-sign the SCEP RA for a CA type so it chains to the CA (RFC 8894).
export const SCEP_RA_CA_SIGNING_SUPPORTED_BY_CA_TYPE: Record<CaType, boolean> = {
  [CaType.INTERNAL]: true,
  [CaType.AWS_PCA]: false,
  [CaType.ADCS]: false,
  [CaType.AZURE_AD_CS]: false,
  [CaType.VENAFI_TPP]: false,
  [CaType.ACME]: false,
  [CaType.DIGICERT]: false,
  [CaType.GODADDY]: false,
  [CaType.ZEROSSL]: false,
  [CaType.AWS_ACM_PUBLIC_CA]: false,
  [CaType.GCP_CAS]: false
};

export const isScepRaCaSigningSupported = (caType: CaType): boolean =>
  SCEP_RA_CA_SIGNING_SUPPORTED_BY_CA_TYPE[caType] ?? false;

export const findCaWithType = async (
  caId: string | null | undefined,
  certificateAuthorityDAL: Pick<TCertificateAuthorityDALFactory, "findByIdWithAssociatedCa">
) => {
  const ca = caId ? await certificateAuthorityDAL.findByIdWithAssociatedCa(caId) : null;
  return { ca, caType: (ca?.externalCa?.type as CaType) ?? CaType.INTERNAL };
};

type TScepCaChainDeps = {
  certificateAuthorityDAL: Pick<TCertificateAuthorityDALFactory, "findById">;
  certificateAuthorityCertDAL: Pick<TCertificateAuthorityCertDALFactory, "findById">;
  kmsDataKeyService: TKmsDataKeyService;
  kmsKeyService: TKmsKeyService;
};

type TScepCa = {
  internalCa?: { keyAlgorithm?: string | null; activeCaCertId?: string | null } | null;
};

export const inspectScepCa = async (ca: TScepCa, deps: TScepCaChainDeps) => {
  if (isCompositeAlgorithm(ca.internalCa?.keyAlgorithm)) {
    return {
      unsupportedReason: `SCEP enrollment can't use this profile's certificate authority, because it has a composite key and SCEP clients only support RSA and ECDSA. Give the profile a certificate authority with an RSA or ECDSA key, or use a different enrollment method.`
    };
  }
  if (!ca.internalCa?.activeCaCertId) return { unsupportedReason: null };

  const activeCaCertChain = await getCaCertChain({ caCertId: ca.internalCa.activeCaCertId, ...deps });
  return {
    unsupportedReason: containsCompositeCertificate(activeCaCertChain.caCert, activeCaCertChain.caCertChain)
      ? `SCEP enrollment can't use this profile's certificate authority, because its certificate chain has a composite certificate and SCEP clients only support RSA and ECDSA. Give the profile a certificate authority whose whole chain is RSA or ECDSA, or use a different enrollment method.`
      : null,
    activeCaCertChain
  };
};

export const getScepUnsupportedReason = async (ca: TScepCa, deps: TScepCaChainDeps) =>
  (await inspectScepCa(ca, deps)).unsupportedReason;

export const assertCaSupportsScep = async (ca: TScepCa, deps: TScepCaChainDeps) => {
  const reason = await getScepUnsupportedReason(ca, deps);
  if (reason) throw new BadRequestError({ message: reason });
};

export const resolveScepRaSigning = async ({
  caId,
  requestedSignRaWithCa,
  certificateAuthorityDAL
}: {
  caId?: string | null;
  requestedSignRaWithCa?: boolean;
  certificateAuthorityDAL: Pick<TCertificateAuthorityDALFactory, "findByIdWithAssociatedCa">;
}): Promise<{ signRaWithCa: boolean; raCaSigningSupported: boolean }> => {
  const { caType } = await findCaWithType(caId, certificateAuthorityDAL);
  const raCaSigningSupported = isScepRaCaSigningSupported(caType);
  if (requestedSignRaWithCa === true && !raCaSigningSupported) {
    throw new BadRequestError({
      message: `CA-signed SCEP RA certificates are not supported for '${caType}' certificate authorities.`
    });
  }
  return { signRaWithCa: requestedSignRaWithCa ?? false, raCaSigningSupported };
};

const buildCaSignedRaCertificate = async (slug: string, caId: string, deps: TGenerateScepRaCertificateDeps) => {
  const { signer } = await getCaSigner({
    caId,
    certificateAuthorityDAL: deps.certificateAuthorityDAL,
    certificateAuthoritySecretDAL: deps.certificateAuthoritySecretDAL,
    kmsDataKeyService: deps.kmsDataKeyService,
    kmsKeyService: deps.kmsKeyService,
    caKeySourceService: deps.caKeySourceService
  });

  const chains = await getCaCertChains({
    caId,
    certificateAuthorityDAL: deps.certificateAuthorityDAL,
    certificateAuthorityCertDAL: deps.certificateAuthorityCertDAL,
    kmsDataKeyService: deps.kmsDataKeyService,
    kmsKeyService: deps.kmsKeyService
  });
  const activeChain = chains[chains.length - 1];
  if (!activeChain) {
    throw new BadRequestError({ message: "Certificate Authority has no active certificate to sign the SCEP RA cert" });
  }
  const caCertificate = new x509.X509Certificate(activeChain.certificate);

  return buildRaCertificate(slug, { signer, caCertificate });
};

const generateScepRaCertificate = async ({
  slug,
  caId,
  signRaWithCa,
  deps
}: {
  slug: string;
  caId?: string | null;
  signRaWithCa: boolean;
  deps: TGenerateScepRaCertificateDeps;
}) => {
  if (!caId || !signRaWithCa) {
    return buildRaCertificate(slug);
  }

  const ca = await deps.certificateAuthorityDAL.findByIdWithAssociatedCa(caId);
  const caType = (ca?.externalCa?.type as CaType) ?? CaType.INTERNAL;
  if (!isScepRaCaSigningSupported(caType)) {
    throw new BadRequestError({
      message: `CA-signed SCEP RA certificates are not supported for '${caType}' certificate authorities.`
    });
  }

  return buildCaSignedRaCertificate(slug, caId, deps);
};

export const generateAndEncryptScepRaCertificate = async ({
  slug,
  caId,
  signRaWithCa,
  projectId,
  deps
}: {
  slug: string;
  caId?: string | null;
  signRaWithCa: boolean;
  projectId: string;
  deps: TGenerateScepRaCertificateDeps;
}): Promise<{ certificatePem: string; expiresAt: Date; encryptedPrivateKey: Buffer }> => {
  const raCert = await generateScepRaCertificate({ slug, caId, signRaWithCa, deps });

  const certificateManagerKmsId = await deps.kmsDataKeyService.getProjectCertificateKmsKeyId(projectId);
  const kmsEncryptor = await deps.kmsKeyService.encryptWithKmsKey({ kmsId: certificateManagerKmsId });
  const { cipherTextBlob } = await kmsEncryptor({ plainText: Buffer.from(raCert.privateKeyDer) });

  return { certificatePem: raCert.certificatePem, expiresAt: raCert.expiresAt, encryptedPrivateKey: cipherTextBlob };
};

export const isSignerCertIssuedByCa = async ({
  signerCertDer,
  signerCert: providedSignerCert,
  caId,
  certificateDAL,
  certificateAuthorityCertDAL,
  certificateAuthorityDAL,
  kmsDataKeyService,
  kmsKeyService,
  shouldThrowLookupErrors = false
}: {
  signerCertDer: Buffer;
  signerCert?: x509.X509Certificate;
  caId: string;
  certificateDAL: Pick<TCertificateDALFactory, "findOneLiveFirst" | "transaction">;
  certificateAuthorityCertDAL: Pick<TCertificateAuthorityCertDALFactory, "find" | "findById">;
  certificateAuthorityDAL: Pick<TCertificateAuthorityDALFactory, "findById">;
  kmsDataKeyService: TKmsDataKeyService;
  kmsKeyService: TKmsKeyService;
  shouldThrowLookupErrors?: boolean;
}): Promise<boolean> => {
  let lookupError: Error | undefined;
  const lookUp = <T>(lookup: Promise<T>) =>
    lookup.catch((error: Error) => {
      lookupError = error;
      throw error;
    });
  try {
    const signerCert = providedSignerCert ?? new x509.X509Certificate(asNonSharedBuffer(signerCertDer));

    if (new Date() > signerCert.notAfter) {
      return false;
    }

    const caCertChains = await lookUp(
      getCaCertChains({
        caId,
        certificateAuthorityCertDAL,
        certificateAuthorityDAL,
        kmsDataKeyService,
        kmsKeyService
      })
    );

    const verifiedChains = await Promise.all(
      caCertChains.map(async (chain) => {
        const caCert = new x509.X509Certificate(chain.certificate);
        const chainCerts = chain.certificateChain
          ? extractX509CertFromChain(chain.certificateChain).map((c) => new x509.X509Certificate(c))
          : [];
        return isCertChainValid([signerCert, caCert, ...chainCerts]);
      })
    );

    const isChainValid = verifiedChains.some(Boolean);
    if (!isChainValid) {
      return false;
    }

    // Check if the certificate has been revoked in the database
    // Use transaction to read from primary DB (not replica) since this is a security-critical check
    const isRevoked = await lookUp(
      certificateDAL.transaction(async (tx) => {
        const revokedCert = await certificateDAL.findOneLiveFirst(
          {
            $in: { serialNumber: getSerialNumberSpellings(signerCert.serialNumber) },
            caId,
            status: CertStatus.REVOKED
          },
          tx
        );
        return Boolean(revokedCert);
      })
    );

    if (isRevoked) {
      return false;
    }

    return true;
  } catch {
    if (shouldThrowLookupErrors && lookupError) throw lookupError;
    return false;
  }
};

export enum ScepRenewalDenyReason {
  InvalidSigner = "invalid-signer",
  SignerDeleted = "signer-deleted",
  WrongProfile = "wrong-profile",
  WrongApplication = "wrong-application",
  SubjectMismatch = "subject-mismatch",
  SubjectAltNameMismatch = "subject-alt-name-mismatch"
}

export type TScepRenewalAuthResult =
  | { authorized: true; isCsrSanMatch: boolean }
  | { authorized: false; reason: ScepRenewalDenyReason };

const DN_WHITESPACE_RE = new RE2("\\s+", "g");

type TCanonicalAttribute = [type: string, value: string];

const compareCanonicalAttributes = (a: TCanonicalAttribute, b: TCanonicalAttribute): number => {
  if (a[0] !== b[0]) return a[0] < b[0] ? -1 : 1;
  if (a[1] === b[1]) return 0;
  return a[1] < b[1] ? -1 : 1;
};

const normalizeX500Name = (name: x509.Name): string => {
  const canonicalRdns = name.toJSON().map((rdn) => {
    const attributes: TCanonicalAttribute[] = [];
    for (const [type, values] of Object.entries(rdn)) {
      const normalizedType = type.toLowerCase();
      for (const value of values) {
        const normalizedValue = value.normalize("NFC").replace(DN_WHITESPACE_RE, " ").trim().toLowerCase();
        attributes.push([normalizedType, normalizedValue]);
      }
    }
    return attributes.sort(compareCanonicalAttributes);
  });

  return JSON.stringify(canonicalRdns);
};

const toHex = (data: ArrayBuffer): string => Buffer.from(data).toString("hex");

const survivesIssuance = (name: GeneralName): boolean => {
  try {
    const single = new GeneralNames();
    single.push(name);
    const modelled = new x509.GeneralNames(AsnConvert.serialize(single)).items;
    return modelled.length === 1 && SUPPORTED_GENERAL_NAME_TYPES.has(modelled[0].type);
  } catch {
    return false;
  }
};

const normalizeIssuedSubjectAltNames = (ext: x509.Extension | null | undefined): string => {
  if (!ext) return JSON.stringify([]);

  let items: readonly x509.GeneralName[] = [];
  try {
    items = new x509.SubjectAlternativeNameExtension(ext.rawData).names.items;
  } catch {
    items = [];
  }

  const entries: TCanonicalAttribute[] = items
    .filter((item) => SUPPORTED_GENERAL_NAME_TYPES.has(item.type))
    .map((item) => {
      const type = String(item.type).toLowerCase();
      const raw = String(item.value).normalize("NFC").trim();
      return [type, type === "dns" ? raw.toLowerCase() : raw];
    });

  return JSON.stringify(entries.sort(compareCanonicalAttributes));
};

const collectStrippedSubjectAltNames = (ext: x509.Extension | null | undefined): string[] => {
  if (!ext) return [];

  let generalNames: GeneralNames;
  try {
    generalNames = AsnConvert.parse(ext.value, GeneralNames);
  } catch {
    return [`unparsed:${toHex(ext.value)}`];
  }

  return generalNames
    .filter((name) => !survivesIssuance(name))
    .map((name) => toHex(AsnConvert.serialize(name)))
    .sort();
};

export const evaluateScepRenewalAuthorization = ({
  isValidSigner,
  storedSignerCert,
  profileId,
  applicationId,
  csrForwardedToCa,
  priorCsrSubjectAltNames,
  csrSubjectName,
  signerCertSubjectName,
  csrSubjectAltNames,
  csrCommonNameCopySubjectAltNames,
  signerCertSubjectAltNames
}: {
  isValidSigner: boolean;
  storedSignerCert?: { profileId?: string | null; applicationId?: string | null; deletedAt?: Date | null } | null;
  profileId: string;
  applicationId?: string | null;
  csrForwardedToCa: boolean;
  priorCsrSubjectAltNames?: x509.Extension | null;
  csrSubjectName: x509.Name;
  signerCertSubjectName: x509.Name;
  csrSubjectAltNames?: x509.Extension | null;
  csrCommonNameCopySubjectAltNames?: x509.Extension | null;
  signerCertSubjectAltNames?: x509.Extension | null;
}): TScepRenewalAuthResult => {
  if (!isValidSigner) {
    return { authorized: false, reason: ScepRenewalDenyReason.InvalidSigner };
  }

  if (storedSignerCert?.deletedAt) {
    return { authorized: false, reason: ScepRenewalDenyReason.SignerDeleted };
  }

  if (!storedSignerCert || storedSignerCert.profileId !== profileId) {
    return { authorized: false, reason: ScepRenewalDenyReason.WrongProfile };
  }

  if ((storedSignerCert.applicationId ?? null) !== (applicationId ?? null)) {
    return { authorized: false, reason: ScepRenewalDenyReason.WrongApplication };
  }

  if (normalizeX500Name(csrSubjectName) !== normalizeX500Name(signerCertSubjectName)) {
    return { authorized: false, reason: ScepRenewalDenyReason.SubjectMismatch };
  }

  const signerCertSans = normalizeIssuedSubjectAltNames(signerCertSubjectAltNames);
  const isCsrSanMatch = normalizeIssuedSubjectAltNames(csrSubjectAltNames) === signerCertSans;
  if (
    !isCsrSanMatch &&
    (!csrCommonNameCopySubjectAltNames ||
      normalizeIssuedSubjectAltNames(csrCommonNameCopySubjectAltNames) !== signerCertSans)
  ) {
    return { authorized: false, reason: ScepRenewalDenyReason.SubjectAltNameMismatch };
  }

  if (csrForwardedToCa) {
    const baselineNames = [
      ...collectStrippedSubjectAltNames(priorCsrSubjectAltNames),
      ...collectStrippedSubjectAltNames(signerCertSubjectAltNames)
    ];
    const csrIntroducesStrippedName = collectStrippedSubjectAltNames(csrSubjectAltNames).some(
      (name) => !baselineNames.includes(name)
    );
    if (csrIntroducesStrippedName) {
      return { authorized: false, reason: ScepRenewalDenyReason.SubjectAltNameMismatch };
    }
  }

  return { authorized: true, isCsrSanMatch };
};

export const getScepCapabilities = ({ allowCertBasedRenewal }: { allowCertBasedRenewal: boolean }): string => {
  const caps = ["POSTPKIOperation", "SHA-256", "SHA-1", "AES", "DES3", "SCEPStandard"];
  if (allowCertBasedRenewal) {
    caps.push("Renewal");
  }
  return caps.join("\n");
};
