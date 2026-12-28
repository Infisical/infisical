import z from "zod";

import { AppConnections } from "../../app-connection-api-docs";
import { AppConnectionProvider } from "../../app-connection-enums";
import { BaseAppConnectionSchema } from "../../app-connection-schemas";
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

export const BaseZeroSslConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.ZeroSSL)
});

export const ZeroSslConnectionSchema = BaseZeroSslConnectionSchema.extend({
  method: z.literal(ZeroSslConnectionMethod.ApiKey),
  credentials: ZeroSslConnectionApiKeyCredentialsSchema
});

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
