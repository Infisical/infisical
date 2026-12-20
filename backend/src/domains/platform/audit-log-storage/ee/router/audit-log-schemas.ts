import RE2 from "re2";
import { z } from "zod";

import { AuditLogEventClass, EventType, UserAgentType } from "@app/domains/platform/audit-log-core/ce/module";
import { AUDIT_LOG_SETTINGS, AUDIT_LOGS } from "@app/lib/api-docs";
import { ActorType } from "@app/lib/auth/actor-types";
import { getLastMidnightDateISO, removeTrailingSlash } from "@app/lib/fn";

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
  eventMetadata: z
    .string()
    .optional()
    .transform((val) => {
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
    })
    .describe(AUDIT_LOGS.EXPORT.eventMetadata),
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
