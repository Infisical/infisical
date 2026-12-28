import z from "zod";

import { AppConnections } from "../../models/app-connection-api-docs";
import { AppConnectionProvider } from "../../models/app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../models/app-connection-maps";
import { ZabbixConnectionMethod } from "../../models/providers/zabbix/zabbix-connection-enums";
import {
  ZabbixConnectionApiTokenCredentialsSchema,
  ValidateZabbixConnectionCredentialsSchema,
  BaseZabbixConnectionSchema
} from "../../models/providers/zabbix/zabbix-connection-schemas";
import {
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "./app-connection-schemas";

export const SanitizedZabbixConnectionSchema = z.discriminatedUnion("method", [
  BaseZabbixConnectionSchema.extend({
    method: z.literal(ZabbixConnectionMethod.ApiToken),
    credentials: ZabbixConnectionApiTokenCredentialsSchema.pick({ instanceUrl: true })
  }).describe(JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.Zabbix]} (API Token)` }))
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
