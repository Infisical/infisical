import { z } from "zod";

import { slugSchema } from "@app/server/lib/schemas";

import { AppConnections } from "../../models/app-connection-api-docs";
import { AppConnectionProvider } from "../../models/app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../models/app-connection-maps";
import { TAppConnectionBaseConfig } from "../../models/app-connection-types";
import {
  CreateAppConnectionCredentialRotationSchema,
  UpdateAppConnectionCredentialRotationSchema
} from "../../models/credential-rotation/app-connection-credential-rotation-schemas";

export const GenericCreateAppConnectionFieldsSchema = (
  app: AppConnectionProvider,
  {
    supportsPlatformManagedCredentials = false,
    supportsGateways = false,
    supportsCredentialRotation = false
  }: TAppConnectionBaseConfig = {}
) =>
  z
    .object({
      name: slugSchema({ field: "name" }).describe(AppConnections.CREATE(app).name),
      description: z
        .string()
        .trim()
        .max(256, "Description cannot exceed 256 characters")
        .nullish()
        .describe(AppConnections.CREATE(app).description),
      projectId: z.string().max(36).optional().describe(AppConnections.CREATE(app).projectId),
      isPlatformManagedCredentials: supportsPlatformManagedCredentials
        ? z.boolean().optional().default(false).describe(AppConnections.CREATE(app).isPlatformManagedCredentials)
        : z
            .literal(false, {
              errorMap: () => ({ message: `Not supported for ${APP_CONNECTION_NAME_MAP[app]} Connections` })
            })
            .optional()
            .describe(`Not supported for ${APP_CONNECTION_NAME_MAP[app]} Connections.`),
      gatewayId: supportsGateways
        ? z.string().uuid().nullish().describe("The Gateway ID to use for this connection.")
        : z
            .undefined({ message: `Not supported for ${APP_CONNECTION_NAME_MAP[app]} Connections` })
            .or(z.null({ message: `Not supported for ${APP_CONNECTION_NAME_MAP[app]} Connections` }))
            .describe(`Not supported for ${APP_CONNECTION_NAME_MAP[app]} Connections.`),
      gatewayPoolId: supportsGateways
        ? z.string().uuid().nullish().describe("The Gateway Pool ID to use for this connection.")
        : z
            .undefined({ message: `Not supported for ${APP_CONNECTION_NAME_MAP[app]} Connections` })
            .or(z.null({ message: `Not supported for ${APP_CONNECTION_NAME_MAP[app]} Connections` }))
            .describe(`Not supported for ${APP_CONNECTION_NAME_MAP[app]} Connections.`),

      isAutoRotationEnabled: supportsCredentialRotation
        ? z.boolean().optional().describe(AppConnections.CREATE(app).isAutoRotationEnabled)
        : z
            .literal(false, {
              errorMap: () => ({ message: `Not supported for ${APP_CONNECTION_NAME_MAP[app]} Connections` })
            })
            .optional()
            .describe(`Not supported for ${APP_CONNECTION_NAME_MAP[app]} Connections.`),

      rotation: supportsCredentialRotation
        ? CreateAppConnectionCredentialRotationSchema.optional().describe(AppConnections.CREATE(app).rotation)
        : z
            .undefined({ message: `Not supported for ${APP_CONNECTION_NAME_MAP[app]} Connections` })
            .or(z.null({ message: `Not supported for ${APP_CONNECTION_NAME_MAP[app]} Connections` }))
            .describe(`Not supported for ${APP_CONNECTION_NAME_MAP[app]} Connections.`)
    })
    .superRefine((data, ctx) => {
      if (data.isAutoRotationEnabled && !data.rotation) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "Rotation details is required when auto rotation is enabled",
          path: ["rotation"]
        });
      }
      if (data.gatewayId && data.gatewayPoolId) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "Cannot specify both a gateway and a gateway pool",
          path: ["gatewayPoolId"]
        });
      }
    });

export const GenericUpdateAppConnectionFieldsSchema = (
  app: AppConnectionProvider,
  {
    supportsPlatformManagedCredentials = false,
    supportsGateways = false,
    supportsCredentialRotation = false
  }: TAppConnectionBaseConfig = {}
) =>
  z
    .object({
      name: slugSchema({ field: "name" }).describe(AppConnections.UPDATE(app).name).optional(),
      description: z
        .string()
        .trim()
        .max(256, "Description cannot exceed 256 characters")
        .nullish()
        .describe(AppConnections.UPDATE(app).description),
      isPlatformManagedCredentials: supportsPlatformManagedCredentials
        ? z.boolean().optional().describe(AppConnections.UPDATE(app).isPlatformManagedCredentials)
        : z
            .literal(false, {
              errorMap: () => ({ message: `Not supported for ${APP_CONNECTION_NAME_MAP[app]} Connections` })
            })
            .optional()
            .describe(`Not supported for ${APP_CONNECTION_NAME_MAP[app]} Connections.`),
      gatewayId: supportsGateways
        ? z.string().uuid().nullish().describe("The Gateway ID to use for this connection.")
        : z
            .undefined({ message: `Not supported for ${APP_CONNECTION_NAME_MAP[app]} Connections` })
            .or(z.null({ message: `Not supported for ${APP_CONNECTION_NAME_MAP[app]} Connections` }))
            .describe(`Not supported for ${APP_CONNECTION_NAME_MAP[app]} Connections.`),
      gatewayPoolId: supportsGateways
        ? z.string().uuid().nullish().describe("The Gateway Pool ID to use for this connection.")
        : z
            .undefined({ message: `Not supported for ${APP_CONNECTION_NAME_MAP[app]} Connections` })
            .or(z.null({ message: `Not supported for ${APP_CONNECTION_NAME_MAP[app]} Connections` }))
            .describe(`Not supported for ${APP_CONNECTION_NAME_MAP[app]} Connections.`),

      isAutoRotationEnabled: supportsCredentialRotation
        ? z.boolean().optional().describe(AppConnections.UPDATE(app).isAutoRotationEnabled)
        : z
            .literal(false, {
              errorMap: () => ({ message: `Not supported for ${APP_CONNECTION_NAME_MAP[app]} Connections` })
            })
            .optional()
            .describe(`Not supported for ${APP_CONNECTION_NAME_MAP[app]} Connections.`),

      rotation: supportsCredentialRotation
        ? UpdateAppConnectionCredentialRotationSchema.optional().describe(AppConnections.UPDATE(app).rotation)
        : z
            .undefined({ message: `Not supported for ${APP_CONNECTION_NAME_MAP[app]} Connections` })
            .or(z.null({ message: `Not supported for ${APP_CONNECTION_NAME_MAP[app]} Connections` }))
            .describe(`Not supported for ${APP_CONNECTION_NAME_MAP[app]} Connections.`)
    })
    .superRefine((data, ctx) => {
      if (data.gatewayId && data.gatewayPoolId) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "Cannot specify both a gateway and a gateway pool",
          path: ["gatewayPoolId"]
        });
      }
    });
