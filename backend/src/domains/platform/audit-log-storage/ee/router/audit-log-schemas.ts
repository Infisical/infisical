import RE2 from "re2";
import { z } from "zod";

import {
  AuditLogEventClass,
  EventType,
  type TAuditLogEvent,
  UserAgentType
} from "@app/domains/platform/audit-log-core/ce/module";
import { AUDIT_LOG_SETTINGS, AUDIT_LOGS } from "@app/lib/api-docs";
import { ActorType } from "@app/lib/auth/actor-types";
import { getLastMidnightDateISO, removeTrailingSlash } from "@app/lib/fn";
import { auditSafeText, SECRET_NAME_MAX_LENGTH } from "@app/server/lib/schemas";

import { AuditLogExportFormat } from "../models/audit-log-export";
import { AuditLogFilter } from "../models/audit-log-filter";

const MAX_AUDIT_LOG_RANGE_MS = AuditLogFilter.MAX_RANGE_DAYS * 24 * 60 * 60 * 1000;

const commaSeparatedEnumList = <T extends z.EnumLike>(enumObj: T) => {
  const values = Object.values(enumObj);
  return z
    .string()
    .max(values.join(",").length)
    .optional()
    .transform((val) => (val ? [...new Set(val.split(","))] : undefined))
    .pipe(z.nativeEnum(enumObj).array().max(values.length).optional());
};

const parseEventMetadataFilter = (val: string | undefined) => {
  if (!val) {
    return undefined;
  }

  return val.split(",").reduce(
    (acc, pair) => {
      const eqIdx = pair.indexOf("=");
      if (eqIdx > 0) {
        const key = pair.slice(0, eqIdx);
        const value = pair.slice(eqIdx + 1);
        if (value) acc[key] = value;
      }
      return acc;
    },
    {} as Record<string, string>
  );
};

const auditLogFilterFields = {
  projectId: z.string().optional().describe(AUDIT_LOGS.EXPORT.projectId),
  environment: z.string().optional().describe(AUDIT_LOGS.EXPORT.environment),
  actorType: z.nativeEnum(ActorType).optional().describe(AUDIT_LOGS.EXPORT.actorType),
  secretPath: z
    .string()
    .optional()
    .transform((val) => (!val ? val : removeTrailingSlash(val)))
    .describe(AUDIT_LOGS.EXPORT.secretPath),
  secretKey: z.string().optional().describe(AUDIT_LOGS.EXPORT.secretKey),
  eventType: commaSeparatedEnumList(EventType),
  eventClass: commaSeparatedEnumList(AuditLogEventClass).describe(AUDIT_LOGS.EXPORT.eventClass),
  userAgentType: z.nativeEnum(UserAgentType).optional().describe(AUDIT_LOGS.EXPORT.userAgentType),
  eventMetadata: z.string().optional().transform(parseEventMetadataFilter).describe(AUDIT_LOGS.EXPORT.eventMetadata),
  startDate: z.string().datetime().optional().describe(AUDIT_LOGS.EXPORT.startDate),
  endDate: z.string().datetime().optional().describe(AUDIT_LOGS.EXPORT.endDate),
  actor: z.string().optional().describe(AUDIT_LOGS.EXPORT.actor),
  certificate: z
    .string()
    .trim()
    .min(1)
    .max(255)
    .regex(new RE2("^[^\\x00-\\x1f\\x7f]+$"), "Certificate filter can't contain control characters")
    .optional()
    .describe(AUDIT_LOGS.EXPORT.certificate)
};

export const withinAuditLogDateRange = (el: { startDate?: string; endDate?: string }, ctx: z.RefinementCtx) => {
  if (el.endDate && el.startDate) {
    const startDate = new Date(el.startDate);
    const endDate = new Date(el.endDate);
    if (endDate < startDate) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["endDate"],
        message: "End date cannot be before start date"
      });
    }
    if (endDate.getTime() - startDate.getTime() > MAX_AUDIT_LOG_RANGE_MS) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["endDate"],
        message: "Dates must be within 3 months"
      });
    }
  }
};

export const auditLogFilterQuerySchema = z.object(auditLogFilterFields).superRefine(withinAuditLogDateRange);

export const auditLogListQuerySchema = z
  .object({
    ...auditLogFilterFields,
    offset: z.coerce.number().default(0).describe(AUDIT_LOGS.EXPORT.offset),
    limit: z.coerce.number().max(1000).default(20).describe(AUDIT_LOGS.EXPORT.limit)
  })
  .superRefine(withinAuditLogDateRange);

// A read without dates covers today, from midnight UTC until now.
export const auditLogDateRange = ({ startDate, endDate }: { startDate?: string; endDate?: string }) => ({
  startDate: startDate || getLastMidnightDateISO(),
  endDate: endDate || new Date().toISOString()
});

// Stricter than the list's filters, because every value is copied into the export's own audit log.
export const auditLogExportQuerySchema = z
  .object({
    ...auditLogFilterFields,
    projectId: z.string().trim().min(1).max(36).optional().describe(AUDIT_LOGS.EXPORT.projectId),
    environment: auditSafeText(z.string().trim().min(1).max(255)).optional().describe(AUDIT_LOGS.EXPORT.environment),
    secretPath: auditSafeText(z.string().min(1).max(5200))
      .optional()
      .transform((val) => (!val ? val : removeTrailingSlash(val)))
      .describe(AUDIT_LOGS.EXPORT.secretPath),
    secretKey: auditSafeText(z.string().min(1))
      .refine(
        (val) => [...val].length <= SECRET_NAME_MAX_LENGTH,
        `Secret key must be ${SECRET_NAME_MAX_LENGTH} or fewer characters`
      )
      .optional()
      .describe(AUDIT_LOGS.EXPORT.secretKey),
    actor: auditSafeText(z.string().trim().min(1).max(255)).optional().describe(AUDIT_LOGS.EXPORT.actor),
    certificate: auditSafeText(z.string().trim().min(1).max(255)).optional().describe(AUDIT_LOGS.EXPORT.certificate),
    eventMetadata: auditSafeText(z.string().max(2048))
      .optional()
      .transform(parseEventMetadataFilter)
      .describe(AUDIT_LOGS.FILE_EXPORT.eventMetadata),
    format: z
      .nativeEnum(AuditLogExportFormat)
      .default(AuditLogExportFormat.Json)
      .describe(AUDIT_LOGS.FILE_EXPORT.format)
  })
  .superRefine((el, ctx) => {
    withinAuditLogDateRange(auditLogDateRange(el), ctx);

    if (!el.projectId) {
      (["environment", "secretPath", "secretKey"] as const).forEach((field) => {
        if (el[field]) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: [field],
            message: `projectId is required when filtering by ${field}`
          });
        }
      });
    }

    if (el.eventMetadata && Object.keys(el.eventMetadata).some((key) => !AuditLogFilter.isSafeMetadataKey(key))) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["eventMetadata"],
        message: "Event metadata keys may only contain letters, numbers, and underscores"
      });
    }
  });

type TExportAuditFilters = NonNullable<
  Extract<TAuditLogEvent, { type: EventType.EXPORT_AUDIT_LOGS }>["metadata"]["filters"]
>;

// The project and dates are recorded on the log itself, so they are left out of the filters.
const FIELDS_NOT_IN_EXPORT_AUDIT_FILTERS = new Set(["projectId", "format", "startDate", "endDate"]);

// The filters an export was asked for, for its audit log. Empty values are left out, and `actor` is recorded as
// `actorId`.
export const exportAuditFiltersOf = (query: z.infer<typeof auditLogExportQuerySchema>): TExportAuditFilters => {
  const filters: TExportAuditFilters = {};
  for (const [field, val] of Object.entries(query)) {
    if (
      !FIELDS_NOT_IN_EXPORT_AUDIT_FILTERS.has(field) &&
      val !== undefined &&
      (!Array.isArray(val) || val.length > 0) &&
      (typeof val !== "object" || Array.isArray(val) || Object.keys(val).length > 0)
    ) {
      Object.assign(filters, { [field === "actor" ? "actorId" : field]: val });
    }
  }
  return filters;
};

export const AuditLogSettingsResponseSchema = z.object({
  auditLogSettings: z.object({
    eventClasses: z
      .object({
        eventClass: z.nativeEnum(AuditLogEventClass).describe(AUDIT_LOG_SETTINGS.eventClass),
        isEnabled: z.boolean().describe(AUDIT_LOG_SETTINGS.isEnabled)
      })
      .array(),
    shouldUseNewPrivilegeSystem: z.boolean().describe(AUDIT_LOG_SETTINGS.shouldUseNewPrivilegeSystem)
  })
});

export const updateAuditLogSettingsBodySchema = (isEnabledDescription: string) =>
  z.object({
    eventClasses: z
      .object({
        eventClass: z.nativeEnum(AuditLogEventClass).describe(AUDIT_LOG_SETTINGS.eventClass),
        isEnabled: z.boolean().describe(isEnabledDescription)
      })
      .array()
      .min(1)
      .max(Object.values(AuditLogEventClass).length)
      .describe(AUDIT_LOG_SETTINGS.eventClasses)
  });
