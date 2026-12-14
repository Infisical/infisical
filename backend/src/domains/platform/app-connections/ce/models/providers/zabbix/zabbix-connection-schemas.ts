import z from "zod";

import { AppConnections } from "../../app-connection-api-docs";
import { AppConnectionProvider } from "../../app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../app-connection-maps";
import {
  BaseAppConnectionSchema,
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "../../app-connection-schemas";
import { ZabbixConnectionMethod } from "./zabbix-connection-enums";

export const ZabbixConnectionApiTokenCredentialsSchema = z.object({
  apiToken: z
    .string()
    .trim()
    .min(1, "API Token required")
    .max(1000)
    .describe(AppConnections.CREDENTIALS.ZABBIX.apiToken),
  instanceUrl: z.string().trim().url("Invalid Instance URL").describe(AppConnections.CREDENTIALS.ZABBIX.instanceUrl)
});

const BaseZabbixConnectionSchema = BaseAppConnectionSchema.extend({ app: z.literal(AppConnectionProvider.Zabbix) });

export const ZabbixConnectionSchema = BaseZabbixConnectionSchema.extend({
  method: z.literal(ZabbixConnectionMethod.ApiToken),
  credentials: ZabbixConnectionApiTokenCredentialsSchema
});

export const SanitizedZabbixConnectionSchema = z.discriminatedUnion("method", [
  BaseZabbixConnectionSchema.extend({
    method: z.literal(ZabbixConnectionMethod.ApiToken),
    credentials: ZabbixConnectionApiTokenCredentialsSchema.pick({ instanceUrl: true })
  }).describe(JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.Zabbix]} (API Token)` }))
]);

export const ValidateZabbixConnectionCredentialsSchema = z.discriminatedUnion("method", [
  z.object({
    method: z
      .literal(ZabbixConnectionMethod.ApiToken)
      .describe(AppConnections.CREATE(AppConnectionProvider.Zabbix).method),
    credentials: ZabbixConnectionApiTokenCredentialsSchema.describe(
      AppConnections.CREATE(AppConnectionProvider.Zabbix).credentials
    )
  })
]);

export const CreateZabbixConnectionSchema = ValidateZabbixConnectionCredentialsSchema.and(
  GenericCreateAppConnectionFieldsSchema(AppConnectionProvider.Zabbix)
);

export const UpdateZabbixConnectionSchema = z
  .object({
    credentials: ZabbixConnectionApiTokenCredentialsSchema.optional().describe(
      AppConnections.UPDATE(AppConnectionProvider.Zabbix).credentials
    )
  })
  .and(GenericUpdateAppConnectionFieldsSchema(AppConnectionProvider.Zabbix));

export const ZabbixConnectionListItemSchema = z
  .object({
    name: z.literal("Zabbix"),
    app: z.literal(AppConnectionProvider.Zabbix),
    methods: z.nativeEnum(ZabbixConnectionMethod).array()
  })
  .describe(JSON.stringify({ title: APP_CONNECTION_NAME_MAP[AppConnectionProvider.Zabbix] }));
