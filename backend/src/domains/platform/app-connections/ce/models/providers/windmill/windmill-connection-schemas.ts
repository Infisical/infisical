import z from "zod";

import { AppConnections } from "../../app-connection-api-docs";
import { AppConnectionProvider } from "../../app-connection-enums";
import { BaseAppConnectionSchema } from "../../app-connection-schemas";
import { WindmillConnectionMethod } from "./windmill-connection-enums";

export const WindmillConnectionAccessTokenCredentialsSchema = z.object({
  accessToken: z
    .string()
    .trim()
    .min(1, "Access Token required")
    .describe(AppConnections.CREDENTIALS.WINDMILL.accessToken),
  instanceUrl: z
    .string()
    .trim()
    .url("Invalid Instance URL")
    .optional()
    .describe(AppConnections.CREDENTIALS.WINDMILL.instanceUrl)
});

export const BaseWindmillConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.Windmill)
});

export const WindmillConnectionSchema = BaseWindmillConnectionSchema.extend({
  method: z.literal(WindmillConnectionMethod.AccessToken),
  credentials: WindmillConnectionAccessTokenCredentialsSchema
});

export const ValidateWindmillConnectionCredentialsSchema = z.discriminatedUnion("method", [
  z.object({
    method: z
      .literal(WindmillConnectionMethod.AccessToken)
      .describe(AppConnections.CREATE(AppConnectionProvider.Windmill).method),
    credentials: WindmillConnectionAccessTokenCredentialsSchema.describe(
      AppConnections.CREATE(AppConnectionProvider.Windmill).credentials
    )
  })
]);
