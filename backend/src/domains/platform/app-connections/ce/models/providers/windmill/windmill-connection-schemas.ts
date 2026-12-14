import z from "zod";

import { AppConnections } from "../../app-connection-api-docs";
import { AppConnectionProvider } from "../../app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../app-connection-maps";
import {
  BaseAppConnectionSchema,
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "../../app-connection-schemas";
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

const BaseWindmillConnectionSchema = BaseAppConnectionSchema.extend({ app: z.literal(AppConnectionProvider.Windmill) });

export const WindmillConnectionSchema = BaseWindmillConnectionSchema.extend({
  method: z.literal(WindmillConnectionMethod.AccessToken),
  credentials: WindmillConnectionAccessTokenCredentialsSchema
});

export const SanitizedWindmillConnectionSchema = z.discriminatedUnion("method", [
  BaseWindmillConnectionSchema.extend({
    method: z.literal(WindmillConnectionMethod.AccessToken),
    credentials: WindmillConnectionAccessTokenCredentialsSchema.pick({
      instanceUrl: true
    })
  }).describe(JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.Windmill]} (Access Token)` }))
]);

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

export const CreateWindmillConnectionSchema = ValidateWindmillConnectionCredentialsSchema.and(
  GenericCreateAppConnectionFieldsSchema(AppConnectionProvider.Windmill)
);

export const UpdateWindmillConnectionSchema = z
  .object({
    credentials: WindmillConnectionAccessTokenCredentialsSchema.optional().describe(
      AppConnections.UPDATE(AppConnectionProvider.Windmill).credentials
    )
  })
  .and(GenericUpdateAppConnectionFieldsSchema(AppConnectionProvider.Windmill));

export const WindmillConnectionListItemSchema = z
  .object({
    name: z.literal("Windmill"),
    app: z.literal(AppConnectionProvider.Windmill),
    methods: z.nativeEnum(WindmillConnectionMethod).array()
  })
  .describe(JSON.stringify({ title: APP_CONNECTION_NAME_MAP[AppConnectionProvider.Windmill] }));
