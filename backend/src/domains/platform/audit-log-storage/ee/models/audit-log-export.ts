import RE2 from "re2";

import { AuditLogActor } from "@app/domains/platform/audit-log-core/ce/module";
import type { ActorType } from "@app/lib/auth/actor-types";

import { AuditLogMatchCount } from "./audit-log-match-count";

export enum AuditLogExportFormat {
  Json = "json",
  Csv = "csv"
}

// The fields a CSV row reads. A JSON row is the whole log as the list returns it.
export type TAuditLogExportRow = {
  id: string;
  createdAt: Date;
  orgId?: string | null;
  projectId?: string | null;
  projectName?: string | null;
  ipAddress?: string | null;
  userAgent?: string | null;
  userAgentType?: string | null;
  event: { type: string; class: string; metadata: unknown };
  actor: { type: string; metadata: unknown };
};

type TAuditLogExportFormatter = {
  contentType: string;
  fileExtension: string;
  header: () => string;
  formatRow: (row: TAuditLogExportRow, index: number) => string;
  footer: (count: number) => string;
};

// A spreadsheet runs a cell starting with one of these as a formula, so the cell gets a leading quote.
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

const actorIdOf = (actor: TAuditLogExportRow["actor"]): string => {
  if (!isRecord(actor.metadata)) return "";
  const idKey = AuditLogActor.METADATA_ID_KEYS[actor.type as ActorType];
  if (!idKey) return "";
  const idValue = actor.metadata[idKey];
  return typeof idValue === "string" ? idValue : "";
};

const actorNameOf = (actor: TAuditLogExportRow["actor"]): string => {
  if (!isRecord(actor.metadata)) return actorIdOf(actor);
  for (const key of ACTOR_READABLE_NAME_KEYS) {
    const value = actor.metadata[key];
    if (typeof value === "string" && value.length > 0) return value;
  }
  return actorIdOf(actor);
};

const formatCsvRow = (row: TAuditLogExportRow): string =>
  [
    row.id,
    row.createdAt,
    row.orgId,
    row.projectId,
    row.projectName,
    row.event.type,
    row.event.class,
    row.actor.type,
    actorIdOf(row.actor),
    actorNameOf(row.actor),
    row.ipAddress,
    row.userAgentType,
    row.userAgent,
    row.event.metadata,
    row.actor.metadata
  ]
    .map(escapeCsvCell)
    .join(",");

const FORMATTERS: Record<AuditLogExportFormat, TAuditLogExportFormatter> = {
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

// A download of the newest logs matching a filter, as a JSON array or a CSV file.
export class AuditLogExport {
  // The same ceiling as the count, so a count of "10,000+" means the file was cut to the newest 10,000.
  static readonly MAX_ROWS = AuditLogMatchCount.CAP;

  static readonly BATCH_SIZE = 1000;

  // Every read and write of one export together, so a slow filter fails instead of holding a connection.
  static readonly DEADLINE_MS = 60_000;

  static readonly COUNT_HEADER = "X-Audit-Log-Export-Count";

  static readonly TRUNCATED_HEADER = "X-Audit-Log-Export-Truncated";

  static readonly TIMEOUT_MESSAGE = "Failed to export audit logs due to timeout. Add more search filters.";

  static formatterOf(format: AuditLogExportFormat): TAuditLogExportFormatter {
    return FORMATTERS[format];
  }

  static filenameOf(format: AuditLogExportFormat, now = new Date()): string {
    return `audit-logs-${now.toISOString().slice(0, 10)}.${FORMATTERS[format].fileExtension}`;
  }
}
