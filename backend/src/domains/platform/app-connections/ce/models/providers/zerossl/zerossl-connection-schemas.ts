import z from "zod";

import { AppConnections } from "../../app-connection-api-docs";
import { AppConnectionProvider } from "../../app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../app-connection-maps";
import {
  BaseAppConnectionSchema,
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "../../app-connection-schemas";
import { ZEROSSL_API_KEY_MAX_LENGTH } from "./zerossl-connection-constants";
import { ZeroSslConnectionMethod } from "./zerossl-connection-enums";

export const ZeroSslConnectionApiKeyCredentialsSchema = z.object({
  apiKey: z
    .string()
    .trim()
    .min(1, "API Access Key required")
    .max(ZEROSSL_API_KEY_MAX_LENGTH, `API Access Key must be at most ${ZEROSSL_API_KEY_MAX_LENGTH} characters`)
    .describe(AppConnections.CREDENTIALS.ZEROSSL.apiKey)
});

const BaseZeroSslConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.ZeroSSL)
});

export const ZeroSslConnectionSchema = BaseZeroSslConnectionSchema.extend({
  method: z.literal(ZeroSslConnectionMethod.ApiKey),
  credentials: ZeroSslConnectionApiKeyCredentialsSchema
});

export const SanitizedZeroSslConnectionSchema = z.discriminatedUnion("method", [
  BaseZeroSslConnectionSchema.extend({
    method: z.literal(ZeroSslConnectionMethod.ApiKey),
    credentials: z.object({})
  }).describe(JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.ZeroSSL]} (API Key)` }))
]);

export const ValidateZeroSslConnectionCredentialsSchema = z.discriminatedUnion("method", [
  z.object({
    method: z
      .literal(ZeroSslConnectionMethod.ApiKey)
      .describe(AppConnections.CREATE(AppConnectionProvider.ZeroSSL).method),
    credentials: ZeroSslConnectionApiKeyCredentialsSchema.describe(
      AppConnections.CREATE(AppConnectionProvider.ZeroSSL).credentials
    )
  })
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
