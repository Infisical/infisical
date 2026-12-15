import z from "zod";

import { AppConnections } from "../../models/app-connection-api-docs";
import { AppConnectionProvider } from "../../models/app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../models/app-connection-maps";
import { BaseAppConnectionSchema } from "../../models/app-connection-schemas";
import { FlyioConnectionMethod } from "../../models/providers/flyio/flyio-connection-enums";
import {
  FlyioConnectionAccessTokenCredentialsSchema,
  ValidateFlyioConnectionCredentialsSchema
} from "../../models/providers/flyio/flyio-connection-schemas";
import {
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "./app-connection-schemas";

const BaseFlyioConnectionSchema = BaseAppConnectionSchema.extend({ app: z.literal(AppConnectionProvider.Flyio) });

export const SanitizedFlyioConnectionSchema = z.discriminatedUnion("method", [
  BaseFlyioConnectionSchema.extend({
    method: z.literal(FlyioConnectionMethod.AccessToken),
    credentials: FlyioConnectionAccessTokenCredentialsSchema.pick({})
  }).describe(JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.Flyio]} (Access Token)` }))
]);

export const CreateFlyioConnectionSchema = ValidateFlyioConnectionCredentialsSchema.and(
  GenericCreateAppConnectionFieldsSchema(AppConnectionProvider.Flyio)
);

export const UpdateFlyioConnectionSchema = z
  .object({
    credentials: FlyioConnectionAccessTokenCredentialsSchema.optional().describe(
      AppConnections.UPDATE(AppConnectionProvider.Flyio).credentials
    )
  })
  .and(GenericUpdateAppConnectionFieldsSchema(AppConnectionProvider.Flyio));

export const FlyioConnectionListItemSchema = z
  .object({
    name: z.literal("Fly.io"),
    app: z.literal(AppConnectionProvider.Flyio),
    methods: z.nativeEnum(FlyioConnectionMethod).array()
  })
  .describe(JSON.stringify({ title: APP_CONNECTION_NAME_MAP[AppConnectionProvider.Flyio] }));
