import z from "zod";

import { AppConnections } from "../../models/app-connection-api-docs";
import { AppConnectionProvider } from "../../models/app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../models/app-connection-maps";
import { WindmillConnectionMethod } from "../../models/providers/windmill/windmill-connection-enums";
import {
  WindmillConnectionAccessTokenCredentialsSchema,
  ValidateWindmillConnectionCredentialsSchema,
  BaseWindmillConnectionSchema
} from "../../models/providers/windmill/windmill-connection-schemas";
import {
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "./app-connection-schemas";

export const SanitizedWindmillConnectionSchema = z.discriminatedUnion("method", [
  BaseWindmillConnectionSchema.extend({
    method: z.literal(WindmillConnectionMethod.AccessToken),
    credentials: WindmillConnectionAccessTokenCredentialsSchema.pick({
      instanceUrl: true
    })
  }).describe(JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.Windmill]} (Access Token)` }))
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
