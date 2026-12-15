import z from "zod";

import { AppConnections } from "../../models/app-connection-api-docs";
import { AppConnectionProvider } from "../../models/app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../models/app-connection-maps";
import { BaseAppConnectionSchema } from "../../models/app-connection-schemas";
import { KeeperConnectionMethod } from "../../models/providers/keeper/keeper-connection-enums";
import {
  KeeperConnectionApiKeyCredentialsSchema,
  ValidateKeeperConnectionCredentialsSchema
} from "../../models/providers/keeper/keeper-connection-schemas";
import {
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "./app-connection-schemas";

const BaseKeeperConnectionSchema = BaseAppConnectionSchema.extend({ app: z.literal(AppConnectionProvider.Keeper) });

export const SanitizedKeeperConnectionSchema = z.discriminatedUnion("method", [
  BaseKeeperConnectionSchema.extend({
    method: z.literal(KeeperConnectionMethod.ApiKey),
    credentials: KeeperConnectionApiKeyCredentialsSchema.pick({ instanceUrl: true })
  }).describe(JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.Keeper]} (API Key)` }))
]);

export const CreateKeeperConnectionSchema = ValidateKeeperConnectionCredentialsSchema.and(
  GenericCreateAppConnectionFieldsSchema(AppConnectionProvider.Keeper)
);

export const UpdateKeeperConnectionSchema = z
  .object({
    credentials: KeeperConnectionApiKeyCredentialsSchema.optional().describe(
      AppConnections.UPDATE(AppConnectionProvider.Keeper).credentials
    )
  })
  .and(GenericUpdateAppConnectionFieldsSchema(AppConnectionProvider.Keeper));

export const KeeperConnectionListItemSchema = z
  .object({
    name: z.literal("Keeper"),
    app: z.literal(AppConnectionProvider.Keeper),
    methods: z.nativeEnum(KeeperConnectionMethod).array()
  })
  .describe(JSON.stringify({ title: APP_CONNECTION_NAME_MAP[AppConnectionProvider.Keeper] }));
