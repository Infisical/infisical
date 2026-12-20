import type { TAuditLogs } from "@app/db/schemas";
import type { TAuditLogEntryRecord } from "@app/domains/platform/audit-log-core/ce/module";
import { logger } from "@app/lib/logger";
import { sanitizeLogPayload, sanitizeLogText } from "@app/lib/validator/log-safe-text";

import type { TAuditLogStorageBackend } from "../dependencies";

const normalizeJsonPayload = (payload: unknown) => {
  if (Array.isArray(payload)) return { data: payload };
  if (typeof payload === "object" && payload !== null) return payload;
  logger.error({ payload }, "audit-log: unexpected audit log payload type, expected object or array");
  return {};
};

// ClickHouse columns are non-nullable strings, so an empty value is "" there and null in Postgres.
const normalizeEmptyValue = (value: string | undefined | null, backend: TAuditLogStorageBackend) => {
  if (!value) return backend === "clickhouse" ? "" : null;
  return value;
};

// audit_logs' text columns in Postgres are varchar(255), and Postgres refuses a longer value rather than cutting it.
const POSTGRES_TEXT_COLUMN_LENGTH = 255;

// Postgres counts that length in code points, and a cut between code units could split a surrogate pair.
const fitTextColumn = <T extends string | null | undefined>(value: T, backend: TAuditLogStorageBackend): T => {
  if (backend !== "postgres" || typeof value !== "string" || value.length <= POSTGRES_TEXT_COLUMN_LENGTH) return value;
  return Array.from(value).slice(0, POSTGRES_TEXT_COLUMN_LENGTH).join("") as T;
};

// A request can nest its JSON thousands of levels deep in a few kilobytes, and serializing that overflows the stack:
// in the database driver, in a consumer, in whoever reads the row back. No retry gets a batch past that, so what
// nests past this depth is cut. No real payload comes close to it.
const MAX_PAYLOAD_DEPTH = 100;
const CUT_PAYLOAD_NOTE = `Truncated: nested more than ${MAX_PAYLOAD_DEPTH} levels deep`;

const isContainer = (value: unknown): value is object => typeof value === "object" && value !== null;

const emptyLike = (container: object): object => (Array.isArray(container) ? [] : {});

// Loops instead of recursing: the depth it looks for is the depth that overflows the stack.
const nestsPastMaxDepth = (payload: object) => {
  const pending: [container: object, depth: number][] = [[payload, 1]];
  while (pending.length) {
    const [container, depth] = pending.pop()!;
    for (const child of Object.values(container)) {
      if (isContainer(child)) {
        if (depth === MAX_PAYLOAD_DEPTH) return true;
        pending.push([child, depth + 1]);
      }
    }
  }
  return false;
};

// The payload with whatever nests past the maximum depth replaced by a note. A copy, made only when something does.
const fitPayloadDepth = <T extends object>(payload: T): T => {
  if (!nestsPastMaxDepth(payload)) return payload;

  const root = emptyLike(payload);
  const pending: [source: object, target: object, depth: number][] = [[payload, root, 1]];
  while (pending.length) {
    const [source, target, depth] = pending.pop()!;
    for (const [key, child] of Object.entries(source)) {
      let kept: unknown = child;
      if (isContainer(child)) {
        if (depth === MAX_PAYLOAD_DEPTH) {
          kept = CUT_PAYLOAD_NOTE;
        } else {
          kept = emptyLike(child);
          pending.push([child, kept as object, depth + 1]);
        }
      }
      // defineProperty, not assignment: a `__proto__` key would set the prototype.
      Object.defineProperty(target, key, { value: kept, enumerable: true, writable: true, configurable: true });
    }
  }
  return root as T;
};

// One buffered entry as a storage row. null for an entry that can't be stored: not an object, or missing the org or
// expiry (written by a pod from before both were resolved when recording).
export const toAuditLogRow = (raw: unknown, backend: TAuditLogStorageBackend): TAuditLogs | null => {
  if (typeof raw !== "object" || raw === null) {
    logger.error("audit-log: skipping non-object audit log buffer entry");
    return null;
  }
  const entry = raw as TAuditLogEntryRecord;
  if (!entry.orgId || !entry.expiresAt) {
    logger.error(
      `audit-log: skipping entry missing resolved metadata [event=${entry.event?.type}] [orgId=${entry.orgId}]`
    );
    return null;
  }

  const createdAt = new Date(entry.createdAt);
  // Sanitized here because the row feeds both storage and the consumers. The columns a request fills are then cut to
  // what Postgres holds, because it fails a whole batch over one value that is too long. Cut after sanitizing, so the
  // characters that strips don't count.
  return {
    id: entry.id,
    actor: entry.actor.type,
    actorMetadata: sanitizeLogPayload(fitPayloadDepth(normalizeJsonPayload(entry.actor.metadata))),
    ipAddress: normalizeEmptyValue(fitTextColumn(sanitizeLogText(entry.ipAddress), backend), backend),
    eventType: entry.event.type,
    eventMetadata: sanitizeLogPayload(
      fitPayloadDepth(normalizeJsonPayload((entry.event as { metadata?: unknown }).metadata))
    ),
    userAgent: normalizeEmptyValue(fitTextColumn(sanitizeLogText(entry.userAgent), backend), backend),
    userAgentType: normalizeEmptyValue(entry.userAgentType, backend),
    projectId: normalizeEmptyValue(fitTextColumn(sanitizeLogText(entry.projectId), backend), backend),
    orgId: entry.orgId,
    expiresAt: new Date(entry.expiresAt),
    createdAt,
    updatedAt: createdAt,
    // ClickHouse has no projectName column.
    ...(backend === "postgres" ? { projectName: fitTextColumn(sanitizeLogText(entry.projectName), backend) } : {})
  };
};
