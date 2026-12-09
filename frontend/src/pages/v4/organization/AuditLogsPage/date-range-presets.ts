const minute = 60 * 1000;
const hour = 60 * minute;
const day = 24 * hour;

export const AUDIT_LOG_RANGE_PRESETS = [
  { value: "15m", label: "15m", ms: 15 * minute, title: "last 15 minutes" },
  { value: "1h", label: "1h", ms: hour, title: "last hour" },
  { value: "24h", label: "24h", ms: day, title: "last 24 hours" },
  { value: "7d", label: "7d", ms: 7 * day, title: "last 7 days" },
  { value: "30d", label: "30d", ms: 30 * day, title: "last 30 days" }
] as const;

export type AuditLogRangePreset = (typeof AUDIT_LOG_RANGE_PRESETS)[number];

export const DEFAULT_AUDIT_LOG_RANGE: AuditLogRangePreset = AUDIT_LOG_RANGE_PRESETS[2];
