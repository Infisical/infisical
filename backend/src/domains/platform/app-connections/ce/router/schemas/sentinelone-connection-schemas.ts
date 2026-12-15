import z from "zod";

import { AppConnections } from "../../models/app-connection-api-docs";
import { AppConnectionProvider } from "../../models/app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../models/app-connection-maps";
import { BaseAppConnectionSchema } from "../../models/app-connection-schemas";
import { SentinelOneConnectionMethod } from "../../models/providers/sentinelone/sentinelone-connection-enums";
import {
  SentinelOneConnectionApiTokenCredentialsSchema,
  ValidateSentinelOneConnectionCredentialsSchema
} from "../../models/providers/sentinelone/sentinelone-connection-schemas";
import {
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "./app-connection-schemas";

const BaseSentinelOneConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.SentinelOne)
});

export const SanitizedSentinelOneConnectionSchema = z.discriminatedUnion("method", [
  BaseSentinelOneConnectionSchema.extend({
    method: z.literal(SentinelOneConnectionMethod.ApiToken),
    credentials: SentinelOneConnectionApiTokenCredentialsSchema.pick({ instanceUrl: true })
  }).describe(JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.SentinelOne]} (API Token)` }))
]);

export const CreateSentinelOneConnectionSchema = ValidateSentinelOneConnectionCredentialsSchema.and(
  GenericCreateAppConnectionFieldsSchema(AppConnectionProvider.SentinelOne)
);

export const UpdateSentinelOneConnectionSchema = z
  .object({
    credentials: SentinelOneConnectionApiTokenCredentialsSchema.optional().describe(
      AppConnections.UPDATE(AppConnectionProvider.SentinelOne).credentials
    )
  })
  .and(GenericUpdateAppConnectionFieldsSchema(AppConnectionProvider.SentinelOne));

export const SentinelOneConnectionListItemSchema = z
  .object({
    name: z.literal("SentinelOne"),
    app: z.literal(AppConnectionProvider.SentinelOne),
    methods: z.nativeEnum(SentinelOneConnectionMethod).array()
  })
  .describe(JSON.stringify({ title: APP_CONNECTION_NAME_MAP[AppConnectionProvider.SentinelOne] }));
