import { z } from "zod";

import { ALERTING } from "@app/lib/api-docs";

import { AlertRunStatus } from "../models/enums";

export const AlertResponseSchema = z.object({
  id: z.string().uuid(),
  name: z.string(),
  description: z.string().nullable(),
  resourceType: z.string(),
  resourceId: z.string().nullable(),
  eventType: z.string(),
  triggerType: z.string(),
  condition: z.unknown().nullable(),
  enabled: z.boolean(),
  orgId: z.string(),
  projectId: z.string().nullable(),
  resourceName: z.string().nullable().optional(),
  filters: z
    .record(z.array(z.object({ id: z.string(), name: z.string().nullable() })))
    .optional()
    .describe(ALERTING.GET.filters),
  channels: z.array(
    z.object({
      id: z.string().uuid(),
      name: z.string(),
      channelType: z.string(),
      enabled: z.boolean(),
      config: z.record(z.unknown()),
      recipients: z.array(z.object({ principalType: z.string(), principalId: z.string() }))
    })
  ),
  lastRun: z
    .object({ timestamp: z.date(), status: z.nativeEnum(AlertRunStatus) })
    .nullable()
    .optional(),
  createdAt: z.date(),
  updatedAt: z.date()
});
