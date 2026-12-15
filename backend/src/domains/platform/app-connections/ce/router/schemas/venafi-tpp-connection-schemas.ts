import z from "zod";

import { AppConnections } from "../../models/app-connection-api-docs";
import { AppConnectionProvider } from "../../models/app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../models/app-connection-maps";
import { BaseAppConnectionSchema } from "../../models/app-connection-schemas";
import { VenafiTppConnectionMethod } from "../../models/providers/venafi-tpp/venafi-tpp-connection-enums";
import {
  VenafiTppOAuthCredentialsSchema,
  ValidateVenafiTppConnectionCredentialsSchema
} from "../../models/providers/venafi-tpp/venafi-tpp-connection-schemas";
import {
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "./app-connection-schemas";

const BaseVenafiTppConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.VenafiTpp)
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
