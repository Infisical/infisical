import z from "zod";

import { AppConnections } from "../../models/app-connection-api-docs";
import { AppConnectionProvider } from "../../models/app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../models/app-connection-maps";
import { BaseAppConnectionSchema } from "../../models/app-connection-schemas";
import { ZeroSslConnectionMethod } from "../../models/providers/zerossl/zerossl-connection-enums";
import {
  ZeroSslConnectionApiKeyCredentialsSchema,
  ValidateZeroSslConnectionCredentialsSchema
} from "../../models/providers/zerossl/zerossl-connection-schemas";
import {
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "./app-connection-schemas";

const BaseZeroSslConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.ZeroSSL)
});

export const SanitizedZeroSslConnectionSchema = z.discriminatedUnion("method", [
  BaseZeroSslConnectionSchema.extend({
    method: z.literal(ZeroSslConnectionMethod.ApiKey),
    credentials: z.object({})
  }).describe(JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.ZeroSSL]} (API Key)` }))
]);

export const CreateZeroSslConnectionSchema = ValidateZeroSslConnectionCredentialsSchema.and(
  GenericCreateAppConnectionFieldsSchema(AppConnectionProvider.ZeroSSL)
);

export const UpdateZeroSslConnectionSchema = z
  .object({
    credentials: ZeroSslConnectionApiKeyCredentialsSchema.optional().describe(
      AppConnections.UPDATE(AppConnectionProvider.ZeroSSL).credentials
    )
  })
  .and(GenericUpdateAppConnectionFieldsSchema(AppConnectionProvider.ZeroSSL));

export const ZeroSslConnectionListItemSchema = z
  .object({
    name: z.literal("ZeroSSL"),
    app: z.literal(AppConnectionProvider.ZeroSSL),
    methods: z.nativeEnum(ZeroSslConnectionMethod).array()
  })
  .describe(JSON.stringify({ title: APP_CONNECTION_NAME_MAP[AppConnectionProvider.ZeroSSL] }));
