import * as x509 from "@peculiar/x509";
import RE2 from "re2";

import { TCertificates } from "@app/db/schemas";
import { keyAlgorithmToAlgCfg } from "@app/lib/certificates/x509-fns";
import { crypto } from "@app/lib/crypto/cryptography";
import { derivePublicKeyFromSecret, getPqcCrypto, isPqcCryptoKey } from "@app/lib/crypto/pqc";
import { isPqcAlgorithm } from "@app/lib/crypto/pqc/pqc-utils";
import { BadRequestError } from "@app/lib/errors";
import { logger } from "@app/lib/logger";
import { ms } from "@app/lib/ms";
import { TCertRequestRequestData } from "@app/services/approval-policy/cert-request/cert-request-policy-types";
import { TCertificateAuthorityWithAssociatedCa } from "@app/services/certificate-authority/certificate-authority-dal";
import { CaCapability, CaStatus, CaType } from "@app/services/certificate-authority/certificate-authority-enums";
import { createDistinguishedName } from "@app/services/certificate-authority/certificate-authority-fns";
import { caSupportsCapability } from "@app/services/certificate-authority/certificate-authority-maps";
import { CertSubjectAlternativeNameType } from "@app/services/certificate-common/certificate-constants";
import { detectSanType } from "@app/services/certificate-common/certificate-issuance-utils";
import {
  CertKeyAlgorithm,
  CertSignatureAlgorithm,
  CertStatus,
  mapLegacyAltNameType,
  TAltNameType,
  toAltNameMappings
} from "@app/services/certificate/certificate-types";

import { CertExtendedKeyUsageType, CertKeyUsageType } from "../certificate-common/certificate-constants";
import {
  extractAlgorithmsFromCSR,
  extractCertificateRequestFromCSR
} from "../certificate-common/certificate-csr-utils";
import {
  isIssuerGeneratedExtensionOid,
  readStoredCustomExtensions,
  toRequestCustomExtensions,
  TRequestCustomExtension,
  TResolvedCustomExtension
} from "../certificate-common/certificate-extension-fns";
import { mapEnumsForValidation } from "../certificate-common/certificate-utils";
import { TCertificateRequest } from "../certificate-policy/certificate-policy-types";
import { parseExtendedKeyUsages, parseKeyUsages } from "./certificate-v3-fns";
import { CertificateRenewalKeySource, TRenewalAttributes, TRenewalAuditChange } from "./certificate-v3-types";

export enum CertificateRenewalMode {
  SelfSigned = "self-signed",
  InternalCa = "internal-ca",
  KeyPreserving = "key-preserving",
  ExternalCa = "external-ca",
  AwaitingApproval = "awaiting-approval"
}

export const certificateSpanToTtl = (notBefore: Date, notAfter: Date): string => {
  const diffMs = notAfter.getTime() - notBefore.getTime();

  const days = Math.floor(diffMs / (1000 * 60 * 60 * 24));
  if (days > 0) return `${days}d`;

  const hours = Math.floor(diffMs / (1000 * 60 * 60));
  if (hours > 0) return `${hours}h`;

  const minutes = Math.floor(diffMs / (1000 * 60));
  if (minutes > 0) return `${minutes}m`;

  return `${Math.floor(diffMs / 1000)}s`;
};

type TRenewalAuditSubject = Pick<
  TCertificates,
  | "commonName"
  | "altNames"
  | "keyUsages"
  | "extendedKeyUsages"
  | "signatureAlgorithm"
  | "keyAlgorithm"
  | "subjectOrganization"
  | "subjectOrganizationalUnit"
  | "subjectCountry"
  | "subjectState"
  | "subjectLocality"
  | "subjectDomainComponents"
  | "isCA"
  | "pathLength"
  | "notBefore"
  | "notAfter"
  | "customExtensions"
>;

const formatBasicConstraints = (isCA: boolean | null | undefined, pathLength: number | null | undefined) =>
  `isCA=${Boolean(isCA)}${pathLength === null || pathLength === undefined ? "" : ` pathLength=${pathLength}`}`;

type TRenewalAttributeDescriptor<K extends keyof TRenewalAttributes> = {
  label: string;
  csrEditable?: true;
  apply: (value: TRenewalAttributes[K]) => Partial<TCertificateRequest>;
  current: (original: TRenewalAuditSubject) => string;
  issued: (request: TCertificateRequest) => string;
};

const text = (value: string | null | undefined) => value ?? "";

const customExtensionList = (extensions: TRequestCustomExtension[] | null | undefined) =>
  (extensions ?? [])
    .map((extension) => `${extension.oid}=${extension.value ?? ""}${extension.critical ? " (critical)" : ""}`)
    .join(",");
const list = (values: readonly string[] | null | undefined) => (values ?? []).join(",");

const RENEWAL_ATTRIBUTES: { [K in keyof TRenewalAttributes]-?: TRenewalAttributeDescriptor<K> } = {
  commonName: {
    label: "common name",
    apply: (value) => ({ commonName: value ?? undefined }),
    current: (original) => text(original.commonName),
    issued: (request) => text(request.commonName)
  },
  organization: {
    label: "organization",
    apply: (value) => ({ organization: value ?? undefined }),
    current: (original) => text(original.subjectOrganization),
    issued: (request) => text(request.organization)
  },
  organizationalUnit: {
    label: "organizational unit",
    apply: (value) => ({ organizationalUnit: value ?? undefined }),
    current: (original) => text(original.subjectOrganizationalUnit),
    issued: (request) => text(request.organizationalUnit)
  },
  country: {
    label: "country",
    apply: (value) => ({ country: value ?? undefined }),
    current: (original) => text(original.subjectCountry),
    issued: (request) => text(request.country)
  },
  state: {
    label: "state",
    apply: (value) => ({ state: value ?? undefined }),
    current: (original) => text(original.subjectState),
    issued: (request) => text(request.state)
  },
  locality: {
    label: "locality",
    apply: (value) => ({ locality: value ?? undefined }),
    current: (original) => text(original.subjectLocality),
    issued: (request) => text(request.locality)
  },
  domainComponents: {
    label: "domain components",
    apply: (value) => ({ domainComponents: value ?? undefined }),
    current: (original) => text(original.subjectDomainComponents),
    issued: (request) => list(request.domainComponents)
  },
  altNames: {
    label: "subject alternative names",
    apply: (value) => ({ subjectAlternativeNames: value }),
    current: (original) => text(original.altNames),
    issued: (request) => (request.subjectAlternativeNames ?? []).map((san) => san.value).join(",")
  },
  keyUsages: {
    label: "key usages",
    apply: (value) => ({ keyUsages: value }),
    current: (original) => list(parseKeyUsages(original.keyUsages)),
    issued: (request) => list(request.keyUsages)
  },
  extendedKeyUsages: {
    label: "extended key usages",
    apply: (value) => ({ extendedKeyUsages: value }),
    current: (original) => list(parseExtendedKeyUsages(original.extendedKeyUsages)),
    issued: (request) => list(request.extendedKeyUsages)
  },
  signatureAlgorithm: {
    label: "signature algorithm",
    apply: (value) => ({ signatureAlgorithm: value }),
    current: (original) => text(original.signatureAlgorithm),
    issued: (request) => text(request.signatureAlgorithm)
  },
  keyAlgorithm: {
    label: "key algorithm",
    apply: (value) => ({ keyAlgorithm: value }),
    current: (original) => text(original.keyAlgorithm),
    issued: (request) => text(request.keyAlgorithm)
  },
  ttl: {
    label: "TTL",
    csrEditable: true,
    apply: (value) => ({ validity: { ttl: value as string } }),
    current: (original) => certificateSpanToTtl(original.notBefore, original.notAfter),
    issued: (request) => text(request.validity?.ttl)
  },
  basicConstraints: {
    label: "basic constraints",
    csrEditable: true,
    apply: (value) => ({ basicConstraints: value }),
    current: (original) => formatBasicConstraints(original.isCA, original.pathLength),
    issued: (request) => formatBasicConstraints(request.basicConstraints?.isCA, request.basicConstraints?.pathLength)
  },
  customExtensions: {
    label: "custom extensions",
    csrEditable: true,
    apply: (value) => ({ customExtensions: value }),
    current: (original) => customExtensionList(toRequestCustomExtensions(original.customExtensions)),
    issued: (request) => customExtensionList(request.customExtensions)
  }
};

const RENEWAL_ATTRIBUTE_KEYS = Object.keys(RENEWAL_ATTRIBUTES) as (keyof TRenewalAttributes)[];

const suppliedAttributeKeys = (attributes: TRenewalAttributes) =>
  RENEWAL_ATTRIBUTE_KEYS.filter((key) => attributes[key] !== undefined);

export const resolveRenewalKeySource = ({
  renewalKeySource,
  csr
}: {
  renewalKeySource?: CertificateRenewalKeySource;
  csr?: string;
}): CertificateRenewalKeySource => {
  const keySource = renewalKeySource ?? CertificateRenewalKeySource.New;

  if (keySource === CertificateRenewalKeySource.Csr && !csr) {
    throw new BadRequestError({
      message: `A certificate signing request is required when renewing with renewalKeySource '${CertificateRenewalKeySource.Csr}'.`
    });
  }

  if (keySource !== CertificateRenewalKeySource.Csr && csr) {
    throw new BadRequestError({
      message: `A certificate signing request can only be supplied with renewalKeySource '${CertificateRenewalKeySource.Csr}', not '${keySource}'.`
    });
  }

  return keySource;
};

export const isCertificateContentEdit = ({
  keySource,
  attributes
}: {
  keySource: CertificateRenewalKeySource;
  attributes?: TRenewalAttributes;
}): boolean => {
  if (keySource === CertificateRenewalKeySource.Csr) return true;
  if (!attributes) return false;

  return suppliedAttributeKeys(attributes).length > 0;
};

export const assertCsrRenewalAttributes = (
  attributes?: TRenewalAttributes,
  { isStoredCsr = false }: { isStoredCsr?: boolean } = {}
) => {
  if (!attributes) return;

  const rejected = suppliedAttributeKeys(attributes)
    .filter((key) => !RENEWAL_ATTRIBUTES[key].csrEditable)
    .map((key) => RENEWAL_ATTRIBUTES[key].label);

  if (rejected.length > 0) {
    const settable = RENEWAL_ATTRIBUTE_KEYS.filter((key) => RENEWAL_ATTRIBUTES[key].csrEditable).map(
      (key) => RENEWAL_ATTRIBUTES[key].label
    );
    throw new BadRequestError({
      message: isStoredCsr
        ? `Reusing this key pair renews from the signing request Infisical holds for it and the certificate's current names, which set ${rejected.join(", ")}. To change them, renew with a new CSR or a new key pair. Only ${settable.join(", ")} can be set when reusing the key pair.`
        : `The CSR is the source of truth for ${rejected.join(", ")}. Update the CSR instead, or renew without one. Only ${settable.join(", ")} can be set alongside a CSR.`
    });
  }
};

type TRenewalSubject = {
  organization?: string;
  organizationalUnit?: string;
  country?: string;
  state?: string;
  locality?: string;
  domainComponents?: string[];
};

export const resolveRenewalCustomExtensions = (
  requested: { exists: boolean; customExtensions: unknown },
  certificate: { customExtensions?: unknown }
): TRequestCustomExtension[] =>
  toRequestCustomExtensions(requested.exists ? requested.customExtensions : certificate.customExtensions);

const splitStoredList = (stored: string | null | undefined): string[] | undefined => {
  const values = (stored ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);

  return values.length ? values : undefined;
};

const askedFor = <T>(exists: boolean, recorded: T[] | null): T[] | null => (exists ? recorded : null);

export const resolveRenewalUsages = (
  requested: { exists: boolean; keyUsages: string[] | null; extendedKeyUsages: string[] | null },
  certificate: { keyUsages?: unknown; extendedKeyUsages?: unknown }
): { keyUsages: CertKeyUsageType[]; extendedKeyUsages: CertExtendedKeyUsageType[] } => ({
  keyUsages: parseKeyUsages(askedFor(requested.exists, requested.keyUsages) ?? certificate.keyUsages),
  extendedKeyUsages: parseExtendedKeyUsages(
    askedFor(requested.exists, requested.extendedKeyUsages) ?? certificate.extendedKeyUsages
  )
});

type TOriginatingRenewalRequest = {
  exists: boolean;
  commonName: string | null;
  organization: string | null;
  organizationalUnit: string | null;
  country: string | null;
  state: string | null;
  locality: string | null;
  domainComponents: string | null;
  altNames: { type: CertSubjectAlternativeNameType; value: string }[] | null;
  keyUsages: string[] | null;
  extendedKeyUsages: string[] | null;
  keyAlgorithm: string | null;
  signatureAlgorithm: string | null;
  customExtensions: unknown;
  csr?: string | null;
};

type TRenewalCertificateFacts = {
  commonName?: string | null;
  subjectOrganization?: string | null;
  subjectOrganizationalUnit?: string | null;
  subjectCountry?: string | null;
  subjectState?: string | null;
  subjectLocality?: string | null;
  subjectDomainComponents?: string | null;
  altNames?: string | null;
  keyUsages?: unknown;
  extendedKeyUsages?: unknown;
  keyAlgorithm?: string | null;
  signatureAlgorithm?: string | null;
  customExtensions?: unknown;
};

const asKeyAlgorithm = (value?: string | null): CertKeyAlgorithm | undefined =>
  Object.values(CertKeyAlgorithm).includes(value as CertKeyAlgorithm) ? (value as CertKeyAlgorithm) : undefined;

const asSignatureAlgorithm = (value?: string | null): CertSignatureAlgorithm | undefined =>
  Object.values(CertSignatureAlgorithm).includes(value as CertSignatureAlgorithm)
    ? (value as CertSignatureAlgorithm)
    : undefined;

export const resolveRenewalAlgorithms = (
  requested: { exists: boolean; keyAlgorithm: string | null; signatureAlgorithm: string | null },
  certificate: { keyAlgorithm?: string | null; signatureAlgorithm?: string | null }
): { keyAlgorithm?: CertKeyAlgorithm; signatureAlgorithm?: CertSignatureAlgorithm } => {
  const asked = requested.exists;

  return {
    keyAlgorithm:
      (asked ? asKeyAlgorithm(requested.keyAlgorithm) : undefined) ?? asKeyAlgorithm(certificate.keyAlgorithm),
    signatureAlgorithm:
      (asked ? asSignatureAlgorithm(requested.signatureAlgorithm) : undefined) ??
      asSignatureAlgorithm(certificate.signatureAlgorithm)
  };
};

export const resolveRenewalSubject = (
  requested: {
    exists: boolean;
    organization: string | null;
    organizationalUnit: string | null;
    country: string | null;
    state: string | null;
    locality: string | null;
    domainComponents: string | null;
  },
  certificate: {
    subjectOrganization?: string | null;
    subjectOrganizationalUnit?: string | null;
    subjectCountry?: string | null;
    subjectState?: string | null;
    subjectLocality?: string | null;
    subjectDomainComponents?: string | null;
  }
): TRenewalSubject => {
  const source = requested.exists
    ? requested
    : {
        organization: certificate.subjectOrganization ?? null,
        organizationalUnit: certificate.subjectOrganizationalUnit ?? null,
        country: certificate.subjectCountry ?? null,
        state: certificate.subjectState ?? null,
        locality: certificate.subjectLocality ?? null,
        domainComponents: certificate.subjectDomainComponents ?? null
      };

  return {
    organization: source.organization || undefined,
    organizationalUnit: source.organizationalUnit || undefined,
    country: source.country || undefined,
    state: source.state || undefined,
    locality: source.locality || undefined,
    domainComponents: splitStoredList(source.domainComponents)
  };
};

const CURRENT_SAN_TYPES = Object.values(CertSubjectAlternativeNameType) as string[];

export const withIssuedRenewalNames = (
  csrRequest: TCertificateRequest,
  issued: { commonName: string | null; altNames?: { type: CertSubjectAlternativeNameType; value: string }[] | null }
): TCertificateRequest => ({
  ...csrRequest,
  commonName: csrRequest.commonName || issued.commonName || undefined,
  subjectAlternativeNames: issued.altNames?.length
    ? issued.altNames.map(({ type, value }) => ({
        type: CURRENT_SAN_TYPES.includes(type) ? type : mapLegacyAltNameType(type as unknown as TAltNameType),
        value
      }))
    : csrRequest.subjectAlternativeNames
});

export const resolveRenewalAltNames = (
  requested: { exists: boolean; altNames: { type: CertSubjectAlternativeNameType; value: string }[] | null },
  certificateAltNames: string | null | undefined
): { type: CertSubjectAlternativeNameType; value: string }[] => {
  const recorded = askedFor(requested.exists, requested.altNames);
  if (recorded) return recorded;

  return (splitStoredList(certificateAltNames) ?? []).map((san) => detectSanType(san));
};

/**
 * Renewal copies the current certificate and applies only what the caller explicitly changed.
 * Profile defaults are deliberately not consulted: they describe what a *new* certificate should
 * look like, and applying them here would silently rewrite fields the caller never touched.
 *
 * A key present with a `null` value clears the field; an absent key keeps the original value.
 */
export const buildRenewalCertificateRequest = ({
  original,
  attributes
}: {
  original: TCertificateRequest;
  attributes?: TRenewalAttributes;
}): TCertificateRequest => {
  if (!attributes) return original;

  return suppliedAttributeKeys(attributes).reduce<TCertificateRequest>(
    (request, key) => ({
      ...request,
      ...(RENEWAL_ATTRIBUTES[key] as TRenewalAttributeDescriptor<typeof key>).apply(attributes[key])
    }),
    original
  );
};

export const buildCsrRenewalCertificateRequest = ({
  csr,
  attributes
}: {
  csr: string;
  attributes?: TRenewalAttributes;
}): TCertificateRequest => {
  const csrRequest = mapEnumsForValidation(extractCertificateRequestFromCSR(csr));
  const { keyAlgorithm, signatureAlgorithm } = extractAlgorithmsFromCSR(csr);

  const requestedBasicConstraints = attributes?.basicConstraints ?? csrRequest.basicConstraints;
  const isCA =
    requestedBasicConstraints?.isCA === true ||
    (csrRequest.keyUsages?.includes(CertKeyUsageType.KEY_CERT_SIGN) ?? false);

  const basicConstraints = isCA
    ? { isCA: true, pathLength: requestedBasicConstraints?.pathLength }
    : requestedBasicConstraints;

  return {
    ...csrRequest,
    keyAlgorithm,
    signatureAlgorithm,
    ...(attributes?.ttl && { validity: { ttl: attributes.ttl } }),
    ...(basicConstraints && { basicConstraints })
  };
};

// Where the CSR is silent, a CSR renewal keeps what the certificate already has, as every other renewal
// does, so an unchanged renewal passes the policy the certificate passed. The signature algorithm always
// comes from the certificate: the CSR's own signature only proves possession of its key and says nothing
// about how the CA signs, so an ECDSA CSR for a certificate an RSA CA signed must not ask for ECDSA.
export const keepCertificateFactsInCsrRenewal = (
  csrRequest: TCertificateRequest,
  certificate: Pick<TCertificateRequest, "signatureAlgorithm" | "keyUsages" | "extendedKeyUsages" | "basicConstraints">
): TCertificateRequest => ({
  ...csrRequest,
  signatureAlgorithm: certificate.signatureAlgorithm ?? csrRequest.signatureAlgorithm,
  keyUsages: csrRequest.keyUsages?.length ? csrRequest.keyUsages : certificate.keyUsages,
  extendedKeyUsages: csrRequest.extendedKeyUsages?.length
    ? csrRequest.extendedKeyUsages
    : certificate.extendedKeyUsages,
  basicConstraints: csrRequest.basicConstraints ?? certificate.basicConstraints
});

export const buildRenewalAuditChanges = (
  replayedRequest: TCertificateRequest,
  issuedRequest: TCertificateRequest
): TRenewalAuditChange[] =>
  RENEWAL_ATTRIBUTE_KEYS.map((field) => ({
    field,
    from: RENEWAL_ATTRIBUTES[field].issued(replayedRequest),
    to: RENEWAL_ATTRIBUTES[field].issued(issuedRequest)
  })).filter(({ from, to }) => from !== to);

export const haveDifferentSubjectAlternativeNames = (
  replayedRequest: TCertificateRequest,
  issuedRequest: TCertificateRequest
) => {
  const typedAltNames = (request: TCertificateRequest) =>
    (request.subjectAlternativeNames ?? []).map((san) => `${san.type}:${san.value}`).join(",");
  return typedAltNames(replayedRequest) !== typedAltNames(issuedRequest);
};

const requestedCustomExtensionKeys = (extensions: unknown) =>
  readStoredCustomExtensions(extensions)
    .filter((extension) => !extension.issuerAdded && !isIssuerGeneratedExtensionOid(extension.oid))
    .map((extension) => `${extension.oid}|${extension.critical ? "critical" : ""}|${extension.value}`)
    .sort()
    .join(",");

export const haveDifferentCustomExtensions = (
  certificateExtensions: unknown,
  renewalExtensions: TResolvedCustomExtension[] | undefined
) => requestedCustomExtensionKeys(certificateExtensions) !== requestedCustomExtensionKeys(renewalExtensions ?? []);

export type TIssuerModifiedField = {
  field: string;
  requested: string;
  issued: string;
};

export const buildRenewalPreview = (requested: TOriginatingRenewalRequest, certificate: TRenewalCertificateFacts) => {
  const subject = resolveRenewalSubject(requested, certificate);
  const usages = resolveRenewalUsages(requested, certificate);
  const algorithms = resolveRenewalAlgorithms(requested, certificate);
  const altNames = resolveRenewalAltNames(requested, certificate.altNames);

  const request = {
    commonName: requested.exists ? (requested.commonName ?? undefined) : (certificate.commonName ?? undefined),
    ...subject,
    ...usages,
    ...algorithms,
    altNames,
    customExtensions: resolveRenewalCustomExtensions(requested, certificate)
  };

  const issuedSubject = {
    commonName: certificate.commonName ?? undefined,
    organization: certificate.subjectOrganization ?? undefined,
    organizationalUnit: certificate.subjectOrganizationalUnit ?? undefined,
    country: certificate.subjectCountry ?? undefined,
    state: certificate.subjectState ?? undefined,
    locality: certificate.subjectLocality ?? undefined
  };

  const joined = (values?: string[]) => (values ?? []).join(",");
  const issuerModifiedFields: TIssuerModifiedField[] = [];
  const note = (field: string, requestedValue?: string, issuedValue?: string) => {
    if ((requestedValue ?? "") !== (issuedValue ?? "")) {
      issuerModifiedFields.push({ field, requested: requestedValue ?? "", issued: issuedValue ?? "" });
    }
  };

  const noteSet = (field: string, requestedValue: string, issuedValue: string) => {
    const normalize = (value: string) => (splitStoredList(value) ?? []).sort().join(",");
    if (normalize(requestedValue) !== normalize(issuedValue)) {
      issuerModifiedFields.push({ field, requested: requestedValue, issued: issuedValue });
    }
  };

  const seededSubject: Record<string, string | undefined> = {
    commonName: request.commonName,
    organization: request.organization,
    organizationalUnit: request.organizationalUnit,
    country: request.country,
    state: request.state,
    locality: request.locality
  };
  Object.entries(issuedSubject).forEach(([field, issuedValue]) => {
    note(field, seededSubject[field], issuedValue);
  });
  note(
    "domainComponents",
    joined(request.domainComponents),
    joined(splitStoredList(certificate.subjectDomainComponents) ?? [])
  );
  noteSet("altNames", joined(altNames.map((san) => san.value)), joined(splitStoredList(certificate.altNames) ?? []));
  noteSet("keyUsages", joined(usages.keyUsages), joined(parseKeyUsages(certificate.keyUsages)));
  noteSet(
    "extendedKeyUsages",
    joined(usages.extendedKeyUsages),
    joined(parseExtendedKeyUsages(certificate.extendedKeyUsages))
  );
  note("keyAlgorithm", algorithms.keyAlgorithm, asKeyAlgorithm(certificate.keyAlgorithm));
  note("signatureAlgorithm", algorithms.signatureAlgorithm, asSignatureAlgorithm(certificate.signatureAlgorithm));

  // Issuer-generated extensions (SCTs, CT poison, CA version) can never be requested, so listing them
  // would flag nearly every public certificate without telling the user anything they can act on.
  const requestableExtensions = (stored: unknown) =>
    readStoredCustomExtensions(stored).filter((extension) => !isIssuerGeneratedExtensionOid(extension.oid));
  const requestedExtensions = requestableExtensions(
    requested.exists ? requested.customExtensions : certificate.customExtensions
  );
  const issuedExtensions = requestableExtensions(certificate.customExtensions);
  const extensionKeys = (extensions: TResolvedCustomExtension[]) =>
    extensions
      .map((extension) => `${extension.oid}|${Boolean(extension.critical)}|${extension.value}`)
      .sort()
      .join("\n");
  if (extensionKeys(requestedExtensions) !== extensionKeys(issuedExtensions)) {
    issuerModifiedFields.push({
      field: "customExtensions",
      requested: requestedExtensions.map((extension) => extension.oid).join(","),
      issued: issuedExtensions.map((extension) => extension.oid).join(",")
    });
  }

  return {
    request,
    issuerModifiedFields,
    hasOriginatingRequest: requested.exists,
    hasOriginatingCsr: Boolean(requested.csr)
  };
};

export const buildRenewalDistinguishedName = (certificateRequest: TCertificateRequest): string =>
  createDistinguishedName({
    commonName: certificateRequest.commonName,
    organization: certificateRequest.organization,
    ou: certificateRequest.organizationalUnit,
    country: certificateRequest.country,
    province: certificateRequest.state,
    locality: certificateRequest.locality,
    domainComponents: certificateRequest.domainComponents
  });

const pemBodyToDer = (pem: string): Buffer<ArrayBuffer> =>
  Buffer.from(pem.replace(new RE2("-----(BEGIN|END)[^-]+-----", "g"), "").replace(new RE2("\\s", "g"), ""), "base64");

export const importKeyPairFromPem = async ({
  privateKeyPem,
  keyAlgorithm
}: {
  privateKeyPem: string;
  keyAlgorithm: CertKeyAlgorithm;
}): Promise<CryptoKeyPair> => {
  const algorithm = keyAlgorithmToAlgCfg(keyAlgorithm);
  const isPqc = isPqcAlgorithm(keyAlgorithm);
  const cryptoEngine = isPqc ? getPqcCrypto() : crypto.nativeCrypto;

  try {
    if (isPqc) {
      const privateKeyDer = pemBodyToDer(privateKeyPem);
      const privateKey = await cryptoEngine.subtle.importKey("pkcs8", privateKeyDer, algorithm, true, ["sign"]);
      if (!isPqcCryptoKey(privateKey)) {
        throw new Error(`Expected a PQC key handle for ${keyAlgorithm}`);
      }
      const { spkiDer } = await derivePublicKeyFromSecret(privateKey.algorithm.name, privateKey.rawKey);
      const publicKey = await cryptoEngine.subtle.importKey("spki", spkiDer, algorithm, true, ["verify"]);
      return { privateKey, publicKey };
    }

    const privateKeyObject = crypto.nativeCrypto.createPrivateKey({
      key: privateKeyPem,
      format: "pem",
      type: "pkcs8"
    });
    const publicKeyObject = crypto.nativeCrypto.createPublicKey(privateKeyObject);

    const privateKey = await cryptoEngine.subtle.importKey(
      "pkcs8",
      privateKeyObject.export({ format: "der", type: "pkcs8" }),
      algorithm,
      true,
      ["sign"]
    );
    const publicKey = await cryptoEngine.subtle.importKey(
      "spki",
      publicKeyObject.export({ format: "der", type: "spki" }),
      algorithm,
      true,
      ["verify"]
    );
    return { privateKey, publicKey };
  } catch (err) {
    logger.error(err, `Failed to import a stored ${keyAlgorithm} private key for renewal`);
    throw new BadRequestError({
      message: `The stored private key could not be reused for renewal because its algorithm '${keyAlgorithm}' is not supported by this server. Renew with a new key pair, or supply a CSR generated from the existing key.`
    });
  }
};

export const buildCsrFromExistingKey = async ({
  privateKeyPem,
  keyAlgorithm,
  certificateRequest
}: {
  privateKeyPem: string;
  keyAlgorithm: CertKeyAlgorithm;
  certificateRequest: TCertificateRequest;
}): Promise<string> => {
  const algorithm = keyAlgorithmToAlgCfg(keyAlgorithm);
  const { privateKey, publicKey } = await importKeyPairFromPem({ privateKeyPem, keyAlgorithm });

  const altNames = toAltNameMappings(certificateRequest.subjectAlternativeNames ?? []);

  const csrObj = await x509.Pkcs10CertificateRequestGenerator.create({
    name: buildRenewalDistinguishedName(certificateRequest),
    keys: { privateKey, publicKey },
    signingAlgorithm: algorithm,
    ...(altNames.length > 0 && {
      extensions: [new x509.SubjectAlternativeNameExtension(altNames, false)]
    })
  });

  return csrObj.toString("pem");
};

export const validateRenewalEligibility = (
  certificate: {
    id: string;
    status: string;
    notBefore: Date;
    notAfter: Date;
    revokedAt?: Date | null;
    renewedByCertificateId?: string | null;
    profileId?: string | null;
    caId?: string | null;
    pkiSubscriberId?: string | null;
  },
  ca: TCertificateAuthorityWithAssociatedCa,
  requestedTtl?: string
) => {
  const errors: string[] = [];

  if (certificate.status !== CertStatus.ACTIVE) {
    errors.push(`Certificate status is ${certificate.status}, must be ${CertStatus.ACTIVE}`);
  }

  const now = new Date();
  if (certificate.notAfter <= now) {
    errors.push("Certificate has already expired. Issue a new certificate instead");
  }

  if (certificate.revokedAt) {
    errors.push("Certificate is revoked and cannot be renewed. Issue a new certificate instead");
  }

  const caType = (ca.externalCa?.type as CaType) ?? CaType.INTERNAL;
  const isImportedCertificate = certificate.pkiSubscriberId != null && !certificate.profileId;

  if (!caSupportsCapability(caType, CaCapability.RENEW_CERTIFICATES)) {
    errors.push(
      `Certificate authority type '${String(caType)}' does not support renewal. Issue a new certificate instead`
    );
  }

  if (isImportedCertificate) {
    errors.push(
      "Externally imported certificates cannot be renewed. Issue a new certificate through a certificate profile instead"
    );
  }

  if (ca.status !== CaStatus.ACTIVE) {
    errors.push(
      ca.status === CaStatus.PENDING_CERTIFICATE && caType === CaType.INTERNAL
        ? "The issuing certificate authority is pending-certificate. Generate its CA certificate (a root CA) or install a signed one (an intermediate CA) before renewing"
        : `The issuing certificate authority is ${ca.status}. Enable it before renewing`
    );
  }

  if (certificate.renewedByCertificateId) {
    errors.push("Certificate has already been renewed. Renew the certificate that replaced it instead");
  }

  const certificateTtlInDays = requestedTtl
    ? Math.ceil(ms(requestedTtl) / (24 * 60 * 60 * 1000))
    : Math.ceil((certificate.notAfter.getTime() - certificate.notBefore.getTime()) / (24 * 60 * 60 * 1000));

  if (ca.internalCa?.notAfter) {
    const caExpiryDate = new Date(ca.internalCa.notAfter);
    const proposedCertExpiryDate = new Date(now.getTime() + certificateTtlInDays * 24 * 60 * 60 * 1000);

    if (proposedCertExpiryDate > caExpiryDate) {
      errors.push(
        `New certificate would expire (${proposedCertExpiryDate.toISOString()}) after its issuing CA (${caExpiryDate.toISOString()}). Request a shorter TTL or renew the CA first`
      );
    }
  }

  return {
    isEligible: errors.length === 0,
    errors
  };
};

export const buildRenewalApprovalSnapshot = ({
  certificateRequest,
  renewalAltNames,
  ttl,
  effectiveSignatureAlgorithm,
  effectiveKeyAlgorithm,
  renewalBasicConstraints,
  resolvedCustomExtensions
}: {
  certificateRequest: TCertificateRequest;
  renewalAltNames: { type: CertSubjectAlternativeNameType; value: string }[];
  ttl: string;
  effectiveSignatureAlgorithm: CertSignatureAlgorithm;
  effectiveKeyAlgorithm: CertKeyAlgorithm;
  renewalBasicConstraints?: { isCA: boolean; pathLength?: number };
  resolvedCustomExtensions?: TResolvedCustomExtension[];
}): TCertRequestRequestData["certificateRequest"] => ({
  commonName: certificateRequest.commonName,
  organization: certificateRequest.organization,
  organizationalUnit: certificateRequest.organizationalUnit,
  country: certificateRequest.country,
  state: certificateRequest.state,
  locality: certificateRequest.locality,
  domainComponents: certificateRequest.domainComponents,
  keyUsages: certificateRequest.keyUsages,
  extendedKeyUsages: certificateRequest.extendedKeyUsages,
  altNames: renewalAltNames,
  validity: { ttl },
  signatureAlgorithm: effectiveSignatureAlgorithm,
  keyAlgorithm: effectiveKeyAlgorithm,
  basicConstraints: renewalBasicConstraints,
  customExtensions: resolvedCustomExtensions
});

const canonicalJson = (value: unknown) =>
  JSON.stringify(value, (_key, nested: unknown) =>
    nested && typeof nested === "object" && !Array.isArray(nested)
      ? Object.fromEntries(Object.entries(nested).sort(([a], [b]) => a.localeCompare(b)))
      : nested
  );

export const isSameRenewalApprovalSnapshot = (
  reviewed: TCertRequestRequestData["certificateRequest"],
  rebuilt: TCertRequestRequestData["certificateRequest"]
) => canonicalJson(reviewed) === canonicalJson(rebuilt);
