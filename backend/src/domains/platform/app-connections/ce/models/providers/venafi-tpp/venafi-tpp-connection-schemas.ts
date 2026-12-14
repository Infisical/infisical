import z from "zod";

import { AppConnections } from "../../app-connection-api-docs";
import { AppConnectionProvider } from "../../app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../app-connection-maps";
import {
  BaseAppConnectionSchema,
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "../../app-connection-schemas";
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

const BaseVenafiTppConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.VenafiTpp)
});

export const VenafiTppConnectionSchema = BaseVenafiTppConnectionSchema.extend({
  method: z.literal(VenafiTppConnectionMethod.OAuth),
  credentials: VenafiTppOAuthCredentialsSchema
});

export const SanitizedVenafiTppConnectionSchema = z.discriminatedUnion("method", [
  BaseVenafiTppConnectionSchema.extend({
    method: z.literal(VenafiTppConnectionMethod.OAuth),
    credentials: VenafiTppOAuthCredentialsSchema.pick({
      tppUrl: true,
      clientId: true,
      username: true
    })
  }).describe(JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.VenafiTpp]} (OAuth)` }))
]);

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

export const CreateVenafiTppConnectionSchema = ValidateVenafiTppConnectionCredentialsSchema.and(
  GenericCreateAppConnectionFieldsSchema(AppConnectionProvider.VenafiTpp, { supportsGateways: true })
);

export const UpdateVenafiTppConnectionSchema = z
  .object({
    credentials: VenafiTppOAuthCredentialsSchema.optional().describe(
      AppConnections.UPDATE(AppConnectionProvider.VenafiTpp).credentials
    )
  })
  .and(GenericUpdateAppConnectionFieldsSchema(AppConnectionProvider.VenafiTpp, { supportsGateways: true }));

export const VenafiTppConnectionListItemSchema = z
  .object({
    name: z.literal("Venafi TPP"),
    app: z.literal(AppConnectionProvider.VenafiTpp),
    methods: z.nativeEnum(VenafiTppConnectionMethod).array()
  })
  .describe(JSON.stringify({ title: APP_CONNECTION_NAME_MAP[AppConnectionProvider.VenafiTpp] }));
