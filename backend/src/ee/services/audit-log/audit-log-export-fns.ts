import RE2 from "re2";

import { ActorType } from "@app/lib/auth/actor-types";

import { AUDIT_LOG_MATCH_COUNT_CAP } from "./audit-log-count-fns";
import { ACTOR_TYPE_TO_METADATA_ID_KEY, TAuditLogRow } from "./audit-log-types";

export enum AuditLogExportFormat {
  Json = "json",
  Csv = "csv"
}

export const AUDIT_LOG_EXPORT_MAX_ROWS = AUDIT_LOG_MATCH_COUNT_CAP;
export const AUDIT_LOG_EXPORT_BATCH_SIZE = 1000;
export const AUDIT_LOG_EXPORT_DEADLINE_MS = 60_000;
export const AUDIT_LOG_EXPORT_COUNT_HEADER = "X-Audit-Log-Export-Count";
export const AUDIT_LOG_EXPORT_TRUNCATED_HEADER = "X-Audit-Log-Export-Truncated";
export const AUDIT_LOG_EXPORT_TIMEOUT_MESSAGE = "Failed to export audit logs due to timeout. Add more search filters.";
export const AUDIT_LOG_SAFE_METADATA_KEY_RE = new RE2("^[a-zA-Z0-9_]+$");

type TAuditLogExportFormatter = {
  contentType: string;
  fileExtension: string;
  header: () => string;
  formatRow: (row: TAuditLogRow, index: number) => string;
  footer: (count: number) => string;
};

const CSV_FORMULA_PREFIX_RE = new RE2("^[=+\\-@\\t\\r\\n\\uFF1D\\uFF0B\\uFF0D\\uFF20]", "u");
const CSV_QUOTED_CHARS_RE = new RE2('[",\\r\\n]');

const CSV_HEADERS = [
  "id",
  "createdAt",
  "orgId",
  "projectId",
  "projectName",
  "eventType",
  "eventClass",
  "actorType",
  "actorId",
  "actorName",
  "ipAddress",
  "userAgentType",
  "userAgent",
  "eventMetadata",
  "actorMetadata"
] as const;

const ACTOR_READABLE_NAME_KEYS = ["email", "name", "username"] as const;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const escapeCsvCell = (value: unknown): string => {
  if (value === null || value === undefined) return "";
  let text: string;
  if (value instanceof Date) {
    text = value.toISOString();
  } else if (typeof value === "object") {
    text = JSON.stringify(value);
  } else {
    text = String(value);
  }
  const safe = CSV_FORMULA_PREFIX_RE.test(text) ? `'${text}` : text;
  return CSV_QUOTED_CHARS_RE.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
};

const extractActorId = (actor: TAuditLogRow["actor"]): string => {
  if (!isRecord(actor.metadata)) return "";
  const idKey = ACTOR_TYPE_TO_METADATA_ID_KEY[actor.type as ActorType];
  if (!idKey) return "";
  const idValue = actor.metadata[idKey];
  return typeof idValue === "string" ? idValue : "";
};

const extractActorName = (actor: TAuditLogRow["actor"]): string => {
  if (!isRecord(actor.metadata)) return "";
  for (const key of ACTOR_READABLE_NAME_KEYS) {
    const val = actor.metadata[key];
    if (typeof val === "string" && val.length > 0) return val;
  }
  return extractActorId(actor);
};

const formatCsvRow = (row: TAuditLogRow): string =>
  [
    row.id,
    row.createdAt,
    row.orgId,
    row.projectId,
    row.projectName,
    row.event.type,
    row.event.class,
    row.actor.type,
    extractActorId(row.actor),
    extractActorName(row.actor),
    row.ipAddress,
    row.userAgentType,
    row.userAgent,
    row.event.metadata,
    row.actor.metadata
  ]
    .map(escapeCsvCell)
    .join(",");

export const AUDIT_LOG_EXPORT_FORMATTERS: Record<AuditLogExportFormat, TAuditLogExportFormatter> = {
  [AuditLogExportFormat.Json]: {
    contentType: "application/json; charset=utf-8",
    fileExtension: "json",
    header: () => "[",
    formatRow: (row, index) => `${index === 0 ? "\n" : ",\n"}${JSON.stringify(row)}`,
    footer: (count) => (count > 0 ? "\n]\n" : "]\n")
  },
  [AuditLogExportFormat.Csv]: {
    contentType: "text/csv; charset=utf-8",
    fileExtension: "csv",
    header: () => `${CSV_HEADERS.join(",")}\n`,
    formatRow: (row) => `${formatCsvRow(row)}\n`,
    footer: () => ""
  }
};

export const buildAuditLogExportFilename = (format: AuditLogExportFormat, now = new Date()): string =>
  `audit-logs-${now.toISOString().slice(0, 10)}.${AUDIT_LOG_EXPORT_FORMATTERS[format].fileExtension}`;
