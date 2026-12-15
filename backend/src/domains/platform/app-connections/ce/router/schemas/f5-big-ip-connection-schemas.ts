import z from "zod";

import { AppConnections } from "../../models/app-connection-api-docs";
import { AppConnectionProvider } from "../../models/app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../models/app-connection-maps";
import { BaseAppConnectionSchema } from "../../models/app-connection-schemas";
import { F5BigIpConnectionMethod } from "../../models/providers/f5-big-ip/f5-big-ip-connection-enums";
import {
  F5BigIpConnectionBasicAuthCredentialsSchema,
  ValidateF5BigIpConnectionCredentialsSchema
} from "../../models/providers/f5-big-ip/f5-big-ip-connection-schemas";
import {
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "./app-connection-schemas";

const BaseF5BigIpConnectionSchema = BaseAppConnectionSchema.extend({ app: z.literal(AppConnectionProvider.F5BigIp) });

export const SanitizedF5BigIpConnectionSchema = z.discriminatedUnion("method", [
  BaseF5BigIpConnectionSchema.extend({
    method: z.literal(F5BigIpConnectionMethod.BasicAuth),
    credentials: F5BigIpConnectionBasicAuthCredentialsSchema.pick({
      hostname: true,
      port: true,
      username: true,
      sslRejectUnauthorized: true,
      sslCertificate: true
    })
  }).describe(JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.F5BigIp]} (Basic Auth)` }))
]);

export const CreateF5BigIpConnectionSchema = ValidateF5BigIpConnectionCredentialsSchema.and(
  GenericCreateAppConnectionFieldsSchema(AppConnectionProvider.F5BigIp, {
    supportsGateways: true
  })
);

export const UpdateF5BigIpConnectionSchema = z
  .object({
    credentials: F5BigIpConnectionBasicAuthCredentialsSchema.optional().describe(
      AppConnections.UPDATE(AppConnectionProvider.F5BigIp).credentials
    )
  })
  .and(
    GenericUpdateAppConnectionFieldsSchema(AppConnectionProvider.F5BigIp, {
      supportsGateways: true
    })
  );

export const F5BigIpConnectionListItemSchema = z
  .object({
    name: z.literal("F5 BIG-IP"),
    app: z.literal(AppConnectionProvider.F5BigIp),
    methods: z.nativeEnum(F5BigIpConnectionMethod).array()
  })
  .describe(JSON.stringify({ title: APP_CONNECTION_NAME_MAP[AppConnectionProvider.F5BigIp] }));
