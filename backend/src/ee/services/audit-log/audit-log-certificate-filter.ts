import RE2 from "re2";

import { isUuidV4 } from "@app/lib/validator/validate-uuid";
import { formatFingerprint, getSerialNumberSpellings } from "@app/services/certificate/certificate-fns";

import { Event } from "./audit-log-types";

// An open-ended metadata type (`Record<string, string>`) would widen the union to `string` and let any key through.
type TKnownKeys<T> = keyof { [K in keyof T as string extends K ? never : K]: T[K] };
export type TAuditLogEventMetadataKey = Event extends infer E
  ? E extends { metadata: infer M }
    ? TKnownKeys<M>
    : never
  : never;

type TObjectListKey = { list: TAuditLogEventMetadataKey; field: string };

// Every event metadata key that names a certificate, in any role (the certificate itself, the one it renewed, the one
// it was revoked through, the request that issued it), so a certificate's history includes the events that name it
// under another key. Keys must exist on a catalog event, so a renamed field fails compilation here.
export const CERTIFICATE_ID_METADATA_KEYS = [
  "certId",
  "certificateId",
  "issuedCertificateId",
  "newCertificateId",
  "originalCertificateId",
  "revokedThroughCertId"
] as const satisfies readonly TAuditLogEventMetadataKey[];

export const CERTIFICATE_ID_LIST_METADATA_KEYS = [
  "certificateIds"
] as const satisfies readonly TAuditLogEventMetadataKey[];

export const CERTIFICATE_ID_OBJECT_LIST_METADATA_KEYS = [
  { list: "certificates", field: "id" }
] as const satisfies readonly TObjectListKey[];

export const CERTIFICATE_SERIAL_METADATA_KEYS = [
  "serialNumber",
  "issuedSerialNumber",
  "existingCertificateSerial",
  "previousSerialNumber",
  "replacedSerialNumber",
  "serverCertificateSerialNumber"
] as const satisfies readonly TAuditLogEventMetadataKey[];

export const CERTIFICATE_SERIAL_LIST_METADATA_KEYS = [
  "certificateSerialNumbers"
] as const satisfies readonly TAuditLogEventMetadataKey[];

export const CERTIFICATE_REQUEST_ID_METADATA_KEYS = [
  "certificateRequestId"
] as const satisfies readonly TAuditLogEventMetadataKey[];

export const CERTIFICATE_COMMON_NAME_METADATA_KEYS = [
  "cn",
  "commonName"
] as const satisfies readonly TAuditLogEventMetadataKey[];

export const CERTIFICATE_COMMON_NAME_OBJECT_LIST_METADATA_KEYS = [
  { list: "certificates", field: "commonName" }
] as const satisfies readonly TObjectListKey[];

export const MAX_CERTIFICATES_PER_COMMON_NAME = 1000;

export type TAuditLogCertificateFilter = {
  certificateIds: string[];
  serialNumbers: string[];
  certificateRequestIds: string[];
  // Lowercased; common names are compared case-insensitively.
  commonName?: string;
};

export type TParsedCertificateFilterValue = {
  certificateId?: string;
  serialNumbers: string[];
  fingerprintSha1?: string;
  fingerprintSha256?: string;
  commonName?: string;
};

// What each store translates into SQL: `values` match exactly, `value` matches case-insensitively.
export type TCertificateFilterMatcher =
  | { kind: "value"; key: string; values: string[] }
  | { kind: "list"; key: string; values: string[] }
  | { kind: "objectList"; key: string; field: string; values: string[] }
  | { kind: "caseInsensitiveValue"; key: string; value: string }
  | { kind: "caseInsensitiveObjectList"; key: string; field: string; value: string };

// Discovery stores serials in uppercase (Node's X509Certificate) and issuance in lowercase, and every lookup
// compares strings exactly, so each spelling is matched in both cases.
export const getSerialNumberSpellingsInEitherCase = (serialNumber: string) => {
  const spellings = getSerialNumberSpellings(serialNumber.toLowerCase());
  return [...new Set([serialNumber, ...spellings, ...spellings.map((spelling) => spelling.toUpperCase())])];
};

const SEPARATORS_RE = new RE2("[\\s:-]", "g");
const HEX_RE = new RE2("^[0-9a-f]+$");
const MAX_HEX_LENGTH = 64;

// Accepts what people copy from openssl, certutil, Venafi or the Infisical UI: a certificate ID, a serial number or
// thumbprint in any case with or without colons, spaces or dashes, or a common name. A 40-character value is both a
// valid serial and a SHA-1 thumbprint, and short hostnames like `db1` are valid hex, so any value that isn't an ID is
// looked up every way it could be read.
export const parseCertificateFilterValue = (value: string): TParsedCertificateFilterValue => {
  const trimmed = value.trim();
  if (isUuidV4(trimmed)) {
    return { certificateId: trimmed.toLowerCase(), serialNumbers: [] };
  }

  const hex = trimmed.replace(SEPARATORS_RE, "").toLowerCase();
  const isHex = Boolean(hex) && hex.length <= MAX_HEX_LENGTH && HEX_RE.test(hex);

  return {
    serialNumbers: isHex ? getSerialNumberSpellingsInEitherCase(hex) : [],
    ...(isHex && hex.length === 40 && { fingerprintSha1: formatFingerprint(hex) }),
    ...(isHex && hex.length === 64 && { fingerprintSha256: formatFingerprint(hex) }),
    commonName: trimmed.toLowerCase()
  };
};

export const buildCertificateFilter = (
  parsed: TParsedCertificateFilterValue,
  matches: { id: string; serialNumber: string }[],
  certificateRequestIds: string[]
): TAuditLogCertificateFilter => ({
  certificateIds: [...new Set([...(parsed.certificateId ? [parsed.certificateId] : []), ...matches.map((m) => m.id)])],
  serialNumbers: [
    ...new Set([
      ...parsed.serialNumbers,
      ...matches.flatMap((match) => getSerialNumberSpellingsInEitherCase(match.serialNumber))
    ])
  ],
  certificateRequestIds: [...new Set(certificateRequestIds)],
  ...(parsed.commonName && { commonName: parsed.commonName })
});

export const getCertificateFilterMatchers = (filter: TAuditLogCertificateFilter): TCertificateFilterMatcher[] => {
  const exact = (kind: "value" | "list", keys: readonly string[], values: string[]): TCertificateFilterMatcher[] =>
    values.length ? keys.map((key) => ({ kind, key, values })) : [];
  const exactInObjects = (keys: readonly TObjectListKey[], values: string[]): TCertificateFilterMatcher[] =>
    values.length ? keys.map(({ list, field }) => ({ kind: "objectList", key: list, field, values })) : [];
  const { certificateIds, serialNumbers, certificateRequestIds, commonName } = filter;

  return [
    ...exact("value", CERTIFICATE_ID_METADATA_KEYS, certificateIds),
    ...exact("list", CERTIFICATE_ID_LIST_METADATA_KEYS, certificateIds),
    ...exactInObjects(CERTIFICATE_ID_OBJECT_LIST_METADATA_KEYS, certificateIds),
    ...exact("value", CERTIFICATE_SERIAL_METADATA_KEYS, serialNumbers),
    ...exact("list", CERTIFICATE_SERIAL_LIST_METADATA_KEYS, serialNumbers),
    ...exact("value", CERTIFICATE_REQUEST_ID_METADATA_KEYS, certificateRequestIds),
    ...(commonName
      ? [
          ...CERTIFICATE_COMMON_NAME_METADATA_KEYS.map((key): TCertificateFilterMatcher => ({
            kind: "caseInsensitiveValue",
            key,
            value: commonName
          })),
          ...CERTIFICATE_COMMON_NAME_OBJECT_LIST_METADATA_KEYS.map(({ list, field }): TCertificateFilterMatcher => ({
            kind: "caseInsensitiveObjectList",
            key: list,
            field,
            value: commonName
          }))
        ]
      : [])
  ];
};
