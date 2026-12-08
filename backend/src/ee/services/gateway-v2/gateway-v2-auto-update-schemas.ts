import { z } from "zod";

import { GATEWAYS } from "@app/lib/api-docs";

import {
  GatewayAutoUpdateMode,
  GatewayAutoUpdateReportSchema,
  GatewayAutoUpdateStatus,
  GatewayCliVersionSchema
} from "./gateway-v2-auto-update-fns";

export const GatewayAutoUpdateViewSchema = z
  .object({
    mode: z.nativeEnum(GatewayAutoUpdateMode).describe(GATEWAYS.RESPONSE.autoUpdateMode),
    pinnedVersion: z.string().nullable().describe(GATEWAYS.RESPONSE.autoUpdatePinnedVersion),
    organizationEnabled: z.boolean().describe(GATEWAYS.RESPONSE.autoUpdateOrganizationEnabled),
    targetVersion: z.string().nullable().describe(GATEWAYS.RESPONSE.autoUpdateTargetVersion),
    status: z
      .object({
        state: z.nativeEnum(GatewayAutoUpdateStatus).describe(GATEWAYS.RESPONSE.autoUpdateStatusState),
        version: z.string().nullable().describe(GATEWAYS.RESPONSE.autoUpdateStatusVersion),
        message: z.string().nullable().describe(GATEWAYS.RESPONSE.autoUpdateStatusMessage),
        reportedAt: z.date().describe(GATEWAYS.RESPONSE.autoUpdateStatusReportedAt)
      })
      .nullable()
      .describe(GATEWAYS.RESPONSE.autoUpdateStatus)
  })
  .describe(GATEWAYS.RESPONSE.autoUpdate);

export const GatewayAutoUpdateSettingsInputSchema = z
  .discriminatedUnion("mode", [
    z.object({ mode: z.literal(GatewayAutoUpdateMode.Latest).describe(GATEWAYS.UPDATE.autoUpdateMode) }),
    z.object({
      mode: z.literal(GatewayAutoUpdateMode.Pinned).describe(GATEWAYS.UPDATE.autoUpdateMode),
      pinnedVersion: GatewayCliVersionSchema.describe(GATEWAYS.UPDATE.autoUpdatePinnedVersion)
    }),
    z.object({ mode: z.literal(GatewayAutoUpdateMode.Manual).describe(GATEWAYS.UPDATE.autoUpdateMode) })
  ])
  .describe(GATEWAYS.UPDATE.autoUpdate);

// A report the platform can't read is dropped rather than failing the heartbeat, which would mark a working
// gateway unreachable. That includes a status value added by a newer CLI.
export const GatewayHeartbeatAutoUpdateReportSchema = GatewayAutoUpdateReportSchema.extend({
  status: GatewayAutoUpdateReportSchema.shape.status.describe(GATEWAYS.HEARTBEAT.autoUpdateStatus),
  version: GatewayAutoUpdateReportSchema.shape.version.describe(GATEWAYS.HEARTBEAT.autoUpdateVersion),
  message: GatewayAutoUpdateReportSchema.shape.message.describe(GATEWAYS.HEARTBEAT.autoUpdateMessage)
})
  .optional()
  .catch(undefined)
  .describe(GATEWAYS.HEARTBEAT.autoUpdate);

export const GatewayAutoUpdateDirectiveSchema = z.object({
  targetVersion: z.string().nullable().describe(GATEWAYS.HEARTBEAT.autoUpdateTargetVersion),
  pinned: z.boolean().describe(GATEWAYS.HEARTBEAT.autoUpdatePinned)
});
