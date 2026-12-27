import type { TAuditLogEvent } from "@app/domains/platform/audit-log-core/ce/module";
import type { TMetadataMatcher, TMetadataScope } from "@app/domains/platform/audit-log-storage/ce/module";

import { CertificateSerialNumber } from "../../ce/models/certificate-serial-number";
import type { CertificateLookup } from "./certificate-lookup";

// An open-ended metadata type (`Record<string, string>`) would widen the union to `string` and let any key through.
type TKnownKeys<T> = keyof { [K in keyof T as string extends K ? never : K]: T[K] };
export type TAuditLogEventMetadataKey = TAuditLogEvent extends infer E
  ? E extends { metadata: infer M }
    ? TKnownKeys<M>
    : never
  : never;

type TObjectListKey = { list: TAuditLogEventMetadataKey; field: string };

// Every event metadata key that names a certificate, in any role (the certificate itself, the one it renewed, the one
// it was revoked through, the request that issued it), so a certificate's history includes the events that name it
// under another key. Keys must exist on a catalog event, so a renamed field fails compilation here.
const CERTIFICATE_ID_METADATA_KEYS = [
  "certId",
  "certificateId",
  "issuedCertificateId",
  "newCertificateId",
  "originalCertificateId",
  "revokedThroughCertId"
] as const satisfies readonly TAuditLogEventMetadataKey[];

const CERTIFICATE_ID_LIST_METADATA_KEYS = ["certificateIds"] as const satisfies readonly TAuditLogEventMetadataKey[];

const CERTIFICATE_ID_OBJECT_LIST_METADATA_KEYS = [
  { list: "certificates", field: "id" }
] as const satisfies readonly TObjectListKey[];

const CERTIFICATE_SERIAL_METADATA_KEYS = [
  "serialNumber",
  "issuedSerialNumber",
  "existingCertificateSerial",
  "previousSerialNumber",
  "replacedSerialNumber",
  "serverCertificateSerialNumber"
] as const satisfies readonly TAuditLogEventMetadataKey[];

const CERTIFICATE_SERIAL_LIST_METADATA_KEYS = [
  "certificateSerialNumbers"
] as const satisfies readonly TAuditLogEventMetadataKey[];

const CERTIFICATE_REQUEST_ID_METADATA_KEYS = [
  "certificateRequestId"
] as const satisfies readonly TAuditLogEventMetadataKey[];

const CERTIFICATE_COMMON_NAME_METADATA_KEYS = [
  "cn",
  "commonName"
] as const satisfies readonly TAuditLogEventMetadataKey[];

const CERTIFICATE_COMMON_NAME_OBJECT_LIST_METADATA_KEYS = [
  { list: "certificates", field: "commonName" }
] as const satisfies readonly TObjectListKey[];

export type TCertificateLogFilterRecord = {
  certificateIds: string[];
  serialNumbers: string[];
  certificateRequestIds: string[];
  // Lowercased; common names are compared case-insensitively.
  commonName?: string;
};

// The audit logs that mention a certificate: by the IDs and serials of the certificates a lookup found (every copy and
// renewal), by their requests, which are recorded before the certificate exists, and by the common name typed. The
// lookup's own serial spellings are kept so a certificate whose row was removed still matches its events.
export class CertificateLogFilter {
  private constructor(
    private readonly certificateIds: string[],
    private readonly serialNumbers: string[],
    private readonly certificateRequestIds: string[],
    private readonly commonName: string | undefined
  ) {}

  static create({
    lookup,
    matches,
    certificateRequestIds
  }: {
    lookup: CertificateLookup;
    matches: { id: string; serialNumber: string }[];
    certificateRequestIds: string[];
  }): CertificateLogFilter {
    const { certificateId, serialNumbers, commonName } = lookup.toJSON();
    return new CertificateLogFilter(
      [...new Set([...(certificateId ? [certificateId] : []), ...matches.map((match) => match.id)])],
      [
        ...new Set([
          ...serialNumbers,
          ...matches.flatMap((match) => CertificateSerialNumber.of(match.serialNumber).spellingsInEitherCase())
        ])
      ],
      [...new Set(certificateRequestIds)],
      commonName || undefined
    );
  }

  // Nothing to match is an empty scope, which matches no log.
  toMetadataScope(): TMetadataScope {
    const exact = (kind: "value" | "list", keys: readonly string[], values: string[]): TMetadataMatcher[] =>
      values.length ? keys.map((key) => ({ kind, key, values })) : [];
    const exactInObjects = (keys: readonly TObjectListKey[], values: string[]): TMetadataMatcher[] =>
      values.length ? keys.map(({ list, field }) => ({ kind: "objectList", key: list, field, values })) : [];
    const { certificateIds, serialNumbers, certificateRequestIds, commonName } = this;

    return {
      anyOf: [
        ...exact("value", CERTIFICATE_ID_METADATA_KEYS, certificateIds),
        ...exact("list", CERTIFICATE_ID_LIST_METADATA_KEYS, certificateIds),
        ...exactInObjects(CERTIFICATE_ID_OBJECT_LIST_METADATA_KEYS, certificateIds),
        ...exact("value", CERTIFICATE_SERIAL_METADATA_KEYS, serialNumbers),
        ...exact("list", CERTIFICATE_SERIAL_LIST_METADATA_KEYS, serialNumbers),
        ...exact("value", CERTIFICATE_REQUEST_ID_METADATA_KEYS, certificateRequestIds),
        ...(commonName
          ? [
              ...CERTIFICATE_COMMON_NAME_METADATA_KEYS.map((key): TMetadataMatcher => ({
                kind: "caseInsensitiveValue",
                key,
                value: commonName
              })),
              ...CERTIFICATE_COMMON_NAME_OBJECT_LIST_METADATA_KEYS.map(({ list, field }): TMetadataMatcher => ({
                kind: "caseInsensitiveObjectList",
                key: list,
                field,
                value: commonName
              }))
            ]
          : [])
      ]
    };
  }

  toJSON(): TCertificateLogFilterRecord {
    return {
      certificateIds: this.certificateIds,
      serialNumbers: this.serialNumbers,
      certificateRequestIds: this.certificateRequestIds,
      ...(this.commonName && { commonName: this.commonName })
    };
  }
}
