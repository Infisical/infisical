import z from "zod";

import { AppConnections } from "../../models/app-connection-api-docs";
import { AppConnectionProvider } from "../../models/app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../models/app-connection-maps";
import { BaseAppConnectionSchema } from "../../models/app-connection-schemas";
import { NetScalerConnectionMethod } from "../../models/providers/netscaler/netscaler-connection-enums";
import {
  NetScalerConnectionBasicAuthCredentialsSchema,
  ValidateNetScalerConnectionCredentialsSchema
} from "../../models/providers/netscaler/netscaler-connection-schemas";
import {
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "./app-connection-schemas";

const BaseNetScalerConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.NetScaler)
});

export const SanitizedNetScalerConnectionSchema = z.discriminatedUnion("method", [
  BaseNetScalerConnectionSchema.extend({
    method: z.literal(NetScalerConnectionMethod.BasicAuth),
    credentials: NetScalerConnectionBasicAuthCredentialsSchema.pick({
      hostname: true,
      port: true,
      username: true,
      sslRejectUnauthorized: true,
      sslCertificate: true
    })
  }).describe(JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.NetScaler]} (Basic Auth)` }))
]);

export const CreateNetScalerConnectionSchema = ValidateNetScalerConnectionCredentialsSchema.and(
  GenericCreateAppConnectionFieldsSchema(AppConnectionProvider.NetScaler, {
    supportsGateways: true
  })
);

export const UpdateNetScalerConnectionSchema = z
  .object({
    credentials: NetScalerConnectionBasicAuthCredentialsSchema.optional().describe(
      AppConnections.UPDATE(AppConnectionProvider.NetScaler).credentials
    )
  })
  .and(
    GenericUpdateAppConnectionFieldsSchema(AppConnectionProvider.NetScaler, {
      supportsGateways: true
    })
  );

export const NetScalerConnectionListItemSchema = z
  .object({
    name: z.literal("NetScaler"),
    app: z.literal(AppConnectionProvider.NetScaler),
    methods: z.nativeEnum(NetScalerConnectionMethod).array()
  })
  .describe(JSON.stringify({ title: APP_CONNECTION_NAME_MAP[AppConnectionProvider.NetScaler] }));
