import z from "zod";

import { AppConnections } from "../../app-connection-api-docs";
import { AppConnectionProvider } from "../../app-connection-enums";
import { BaseAppConnectionSchema } from "../../app-connection-schemas";
import { VenafiTppConnectionMethod } from "./venafi-tpp-connection-enums";

export const VenafiTppOAuthCredentialsSchema = z.object({
  tppUrl: z
    .string()
    .trim()
    .min(1, "TPP URL required")
    .max(512)
    .refine((value) => value.startsWith("https://"), "TPP URL must use HTTPS")
    .describe(AppConnections.CREDENTIALS.VENAFI_TPP.tppUrl),
  clientId: z
    .string()
    .trim()
    .min(1, "Client ID required")
    .max(255)
    .describe(AppConnections.CREDENTIALS.VENAFI_TPP.clientId),
  username: z
    .string()
    .trim()
    .min(1, "Username required")
    .max(255)
    .describe(AppConnections.CREDENTIALS.VENAFI_TPP.username),
  password: z
    .string()
    .trim()
    .min(1, "Password required")
    .max(255)
    .describe(AppConnections.CREDENTIALS.VENAFI_TPP.password)
});

export const BaseVenafiTppConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.VenafiTpp)
});

export const VenafiTppConnectionSchema = BaseVenafiTppConnectionSchema.extend({
  method: z.literal(VenafiTppConnectionMethod.OAuth),
  credentials: VenafiTppOAuthCredentialsSchema
});

export const ValidateVenafiTppConnectionCredentialsSchema = z.discriminatedUnion("method", [
  z.object({
    method: z
      .literal(VenafiTppConnectionMethod.OAuth)
      .describe(AppConnections.CREATE(AppConnectionProvider.VenafiTpp).method),
    credentials: VenafiTppOAuthCredentialsSchema.describe(
      AppConnections.CREATE(AppConnectionProvider.VenafiTpp).credentials
    )
  })
]);
