import RE2 from "re2";

import { isUuidV4 } from "@app/lib/validator/validate-uuid";
import { formatFingerprint, getSerialNumberSpellings } from "@app/services/certificate/certificate-fns";

import { Event } from "./audit-log-types";

type TEventMetadataKey = Event extends infer E ? (E extends { metadata: infer M } ? keyof M : never) : never;

// Every event metadata key that holds a certificate's ID or serial number, in any role (the certificate itself, the
// one it renewed, the one it was revoked through), so a certificate's history includes the events that name it
// under another key. Keys must exist on a catalog event, so a renamed field fails compilation here.
export const CERTIFICATE_ID_METADATA_KEYS = [
  "certId",
  "certificateId",
  "issuedCertificateId",
  "newCertificateId",
  "originalCertificateId",
  "revokedThroughCertId"
] as const satisfies readonly TEventMetadataKey[];

export const CERTIFICATE_ID_LIST_METADATA_KEYS = ["certificateIds"] as const satisfies readonly TEventMetadataKey[];

export const CERTIFICATE_SERIAL_METADATA_KEYS = [
  "serialNumber",
  "issuedSerialNumber",
  "existingCertificateSerial",
  "previousSerialNumber",
  "replacedSerialNumber",
  "serverCertificateSerialNumber"
] as const satisfies readonly TEventMetadataKey[];

export const CERTIFICATE_SERIAL_LIST_METADATA_KEYS = [
  "certificateSerialNumbers"
] as const satisfies readonly TEventMetadataKey[];

export type TAuditLogCertificateFilter = {
  certificateIds: string[];
  serialNumbers: string[];
};

export type TParsedCertificateFilterValue = {
  certificateId?: string;
  serialNumbers: string[];
  fingerprintSha1?: string;
  fingerprintSha256?: string;
};

// Discovery stores serials in uppercase (Node's X509Certificate) and issuance in lowercase, and every lookup
// compares strings exactly, so each spelling is matched in both cases.
export const getSerialNumberSpellingsInEitherCase = (serialNumber: string) => {
  const spellings = getSerialNumberSpellings(serialNumber.toLowerCase());
  return [...new Set([serialNumber, ...spellings, ...spellings.map((spelling) => spelling.toUpperCase())])];
};

const SEPARATORS_RE = new RE2("[\\s:-]", "g");
const HEX_RE = new RE2("^[0-9a-f]+$");
const MAX_HEX_LENGTH = 64;

// Accepts what people copy from openssl, certutil, Venafi or the Infisical UI: a certificate ID, or a serial number or
// thumbprint in any case, with or without colons, spaces or dashes. A 40-character value is both a valid serial and a
// SHA-1 thumbprint, so it is looked up as both.
export const parseCertificateFilterValue = (value: string): TParsedCertificateFilterValue | null => {
  const trimmed = value.trim();
  if (isUuidV4(trimmed)) {
    return { certificateId: trimmed.toLowerCase(), serialNumbers: [] };
  }

  const hex = trimmed.replace(SEPARATORS_RE, "").toLowerCase();
  if (!hex || hex.length > MAX_HEX_LENGTH || !HEX_RE.test(hex)) return null;

  return {
    serialNumbers: getSerialNumberSpellingsInEitherCase(hex),
    ...(hex.length === 40 && { fingerprintSha1: formatFingerprint(hex) }),
    ...(hex.length === 64 && { fingerprintSha256: formatFingerprint(hex) })
  };
};

export const buildCertificateFilter = (
  parsed: TParsedCertificateFilterValue,
  matches: { id: string; serialNumber: string }[]
): TAuditLogCertificateFilter => ({
  certificateIds: [...new Set([...(parsed.certificateId ? [parsed.certificateId] : []), ...matches.map((m) => m.id)])],
  serialNumbers: [
    ...new Set([
      ...parsed.serialNumbers,
      ...matches.flatMap((match) => getSerialNumberSpellingsInEitherCase(match.serialNumber))
    ])
  ]
});
