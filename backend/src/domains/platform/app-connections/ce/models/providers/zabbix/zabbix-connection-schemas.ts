import z from "zod";

import { AppConnections } from "../../app-connection-api-docs";
import { AppConnectionProvider } from "../../app-connection-enums";
import { BaseAppConnectionSchema } from "../../app-connection-schemas";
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

export const BaseZabbixConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.Zabbix)
});

export const ZabbixConnectionSchema = BaseZabbixConnectionSchema.extend({
  method: z.literal(ZabbixConnectionMethod.ApiToken),
  credentials: ZabbixConnectionApiTokenCredentialsSchema
});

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
