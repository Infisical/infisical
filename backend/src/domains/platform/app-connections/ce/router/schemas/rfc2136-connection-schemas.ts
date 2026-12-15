import z from "zod";

import { AppConnections } from "../../models/app-connection-api-docs";
import { AppConnectionProvider } from "../../models/app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../models/app-connection-maps";
import { BaseAppConnectionSchema } from "../../models/app-connection-schemas";
import { Rfc2136ConnectionMethod } from "../../models/providers/rfc2136/rfc2136-connection-enums";
import {
  Rfc2136ConnectionTsigKeyCredentialsSchema,
  ValidateRfc2136ConnectionCredentialsSchema
} from "../../models/providers/rfc2136/rfc2136-connection-schemas";
import {
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "./app-connection-schemas";

const BaseRfc2136ConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.Rfc2136)
});

export const SanitizedRfc2136ConnectionSchema = z.discriminatedUnion("method", [
  BaseRfc2136ConnectionSchema.extend({
    method: z.literal(Rfc2136ConnectionMethod.TsigKey),
    credentials: Rfc2136ConnectionTsigKeyCredentialsSchema.pick({
      host: true,
      port: true,
      tsigKeyName: true,
      tsigAlgorithm: true
    })
  }).describe(JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.Rfc2136]} (TSIG Key)` }))
]);

export const CreateRfc2136ConnectionSchema = ValidateRfc2136ConnectionCredentialsSchema.and(
  GenericCreateAppConnectionFieldsSchema(AppConnectionProvider.Rfc2136, {
    supportsGateways: true
  })
);

export const UpdateRfc2136ConnectionSchema = z
  .object({
    credentials: Rfc2136ConnectionTsigKeyCredentialsSchema.optional().describe(
      AppConnections.UPDATE(AppConnectionProvider.Rfc2136).credentials
    )
  })
  .and(
    GenericUpdateAppConnectionFieldsSchema(AppConnectionProvider.Rfc2136, {
      supportsGateways: true
    })
  );

export const Rfc2136ConnectionListItemSchema = z
  .object({
    name: z.literal("DNS Server (RFC 2136)"),
    app: z.literal(AppConnectionProvider.Rfc2136),
    methods: z.nativeEnum(Rfc2136ConnectionMethod).array()
  })
  .describe(JSON.stringify({ title: APP_CONNECTION_NAME_MAP[AppConnectionProvider.Rfc2136] }));
