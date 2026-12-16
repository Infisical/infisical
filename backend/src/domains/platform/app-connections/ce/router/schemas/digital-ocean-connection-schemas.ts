import z from "zod";

import { AppConnections } from "../../models/app-connection-api-docs";
import { AppConnectionProvider } from "../../models/app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../models/app-connection-maps";
import { DigitalOceanConnectionMethod } from "../../models/providers/digital-ocean/digital-ocean-connection-constants";
import {
  DigitalOceanConnectionMethodSchema,
  DigitalOceanConnectionAccessTokenCredentialsSchema,
  ValidateDigitalOceanConnectionCredentialsSchema,
  BaseDigitalOceanConnectionSchema
} from "../../models/providers/digital-ocean/digital-ocean-connection-schemas";
import {
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "./app-connection-schemas";

export const SanitizedDigitalOceanConnectionSchema = z.discriminatedUnion("method", [
  BaseDigitalOceanConnectionSchema.extend({
    method: DigitalOceanConnectionMethodSchema,
    credentials: DigitalOceanConnectionAccessTokenCredentialsSchema.pick({})
  }).describe(
    JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.DigitalOcean]} (Access Token)` })
  )
]);

export const CreateDigitalOceanConnectionSchema = ValidateDigitalOceanConnectionCredentialsSchema.and(
  GenericCreateAppConnectionFieldsSchema(AppConnectionProvider.DigitalOcean)
);

export const UpdateDigitalOceanConnectionSchema = z
  .object({
    credentials: DigitalOceanConnectionAccessTokenCredentialsSchema.optional().describe(
      AppConnections.UPDATE(AppConnectionProvider.DigitalOcean).credentials
    )
  })
  .and(GenericUpdateAppConnectionFieldsSchema(AppConnectionProvider.DigitalOcean));

export const DigitalOceanConnectionListItemSchema = z
  .object({
    name: z.literal("Digital Ocean"),
    app: z.literal(AppConnectionProvider.DigitalOcean),
    methods: z.nativeEnum(DigitalOceanConnectionMethod).array()
  })
  .describe(JSON.stringify({ title: APP_CONNECTION_NAME_MAP[AppConnectionProvider.DigitalOcean] }));
