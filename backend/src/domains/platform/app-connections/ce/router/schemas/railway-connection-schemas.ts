import z from "zod";

import { AppConnections } from "../../models/app-connection-api-docs";
import { AppConnectionProvider } from "../../models/app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../models/app-connection-maps";
import { BaseAppConnectionSchema } from "../../models/app-connection-schemas";
import { RailwayConnectionMethod } from "../../models/providers/railway/railway-connection-constants";
import {
  RailwayConnectionMethodSchema,
  RailwayConnectionAccessTokenCredentialsSchema,
  ValidateRailwayConnectionCredentialsSchema
} from "../../models/providers/railway/railway-connection-schemas";
import {
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "./app-connection-schemas";

const BaseRailwayConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.Railway)
});

export const SanitizedRailwayConnectionSchema = z.discriminatedUnion("method", [
  BaseRailwayConnectionSchema.extend({
    method: RailwayConnectionMethodSchema,
    credentials: RailwayConnectionAccessTokenCredentialsSchema.pick({})
  }).describe(JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.Railway]} (Access Token)` }))
]);

export const CreateRailwayConnectionSchema = ValidateRailwayConnectionCredentialsSchema.and(
  GenericCreateAppConnectionFieldsSchema(AppConnectionProvider.Railway)
);

export const UpdateRailwayConnectionSchema = z
  .object({
    credentials: RailwayConnectionAccessTokenCredentialsSchema.optional().describe(
      AppConnections.UPDATE(AppConnectionProvider.Railway).credentials
    )
  })
  .and(GenericUpdateAppConnectionFieldsSchema(AppConnectionProvider.Railway));

export const RailwayConnectionListItemSchema = z
  .object({
    name: z.literal("Railway"),
    app: z.literal(AppConnectionProvider.Railway),
    methods: z.nativeEnum(RailwayConnectionMethod).array()
  })
  .describe(JSON.stringify({ title: APP_CONNECTION_NAME_MAP[AppConnectionProvider.Railway] }));
