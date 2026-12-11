import z from "zod";

import { AppConnections } from "@app/lib/api-docs";
import { AppConnection } from "@app/services/app-connection/app-connection-enums";
import {
  BaseAppConnectionSchema,
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "@app/services/app-connection/app-connection-schemas";

import { APP_CONNECTION_NAME_MAP } from "../app-connection-maps";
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
  app: z.literal(AppConnection.ZeroSSL)
});

export const ZeroSslConnectionSchema = BaseZeroSslConnectionSchema.extend({
  method: z.literal(ZeroSslConnectionMethod.ApiKey),
  credentials: ZeroSslConnectionApiKeyCredentialsSchema
});

export const SanitizedZeroSslConnectionSchema = z.discriminatedUnion("method", [
  BaseZeroSslConnectionSchema.extend({
    method: z.literal(ZeroSslConnectionMethod.ApiKey),
    credentials: z.object({})
  }).describe(JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnection.ZeroSSL]} (API Key)` }))
]);

export const ValidateZeroSslConnectionCredentialsSchema = z.discriminatedUnion("method", [
  z.object({
    method: z.literal(ZeroSslConnectionMethod.ApiKey).describe(AppConnections.CREATE(AppConnection.ZeroSSL).method),
    credentials: ZeroSslConnectionApiKeyCredentialsSchema.describe(
      AppConnections.CREATE(AppConnection.ZeroSSL).credentials
    )
  })
]);

export const CreateZeroSslConnectionSchema = ValidateZeroSslConnectionCredentialsSchema.and(
  GenericCreateAppConnectionFieldsSchema(AppConnection.ZeroSSL)
);

export const UpdateZeroSslConnectionSchema = z
  .object({
    credentials: ZeroSslConnectionApiKeyCredentialsSchema.optional().describe(
      AppConnections.UPDATE(AppConnection.ZeroSSL).credentials
    )
  })
  .and(GenericUpdateAppConnectionFieldsSchema(AppConnection.ZeroSSL));

export const ZeroSslConnectionListItemSchema = z
  .object({
    name: z.literal("ZeroSSL"),
    app: z.literal(AppConnection.ZeroSSL),
    methods: z.nativeEnum(ZeroSslConnectionMethod).array()
  })
  .describe(JSON.stringify({ title: APP_CONNECTION_NAME_MAP[AppConnection.ZeroSSL] }));
