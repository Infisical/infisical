import z from "zod";

import { AppConnections } from "../../models/app-connection-api-docs";
import { AppConnectionProvider } from "../../models/app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../models/app-connection-maps";
import { BaseAppConnectionSchema } from "../../models/app-connection-schemas";
import { PowerDnsConnectionMethod } from "../../models/providers/powerdns/powerdns-connection-enums";
import {
  PowerDnsConnectionApiKeyCredentialsSchema,
  ValidatePowerDnsConnectionCredentialsSchema
} from "../../models/providers/powerdns/powerdns-connection-schemas";
import {
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "./app-connection-schemas";

const BasePowerDnsConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.PowerDns)
});

export const SanitizedPowerDnsConnectionSchema = z.discriminatedUnion("method", [
  BasePowerDnsConnectionSchema.extend({
    method: z.literal(PowerDnsConnectionMethod.ApiKey),
    credentials: PowerDnsConnectionApiKeyCredentialsSchema.pick({
      apiUrl: true,
      serverId: true,
      sslRejectUnauthorized: true,
      sslCertificate: true
    })
  }).describe(JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.PowerDns]} (API Key)` }))
]);

export const CreatePowerDnsConnectionSchema = ValidatePowerDnsConnectionCredentialsSchema.and(
  GenericCreateAppConnectionFieldsSchema(AppConnectionProvider.PowerDns, {
    supportsGateways: true
  })
);

export const UpdatePowerDnsConnectionSchema = z
  .object({
    credentials: PowerDnsConnectionApiKeyCredentialsSchema.optional().describe(
      AppConnections.UPDATE(AppConnectionProvider.PowerDns).credentials
    )
  })
  .and(
    GenericUpdateAppConnectionFieldsSchema(AppConnectionProvider.PowerDns, {
      supportsGateways: true
    })
  );

export const PowerDnsConnectionListItemSchema = z
  .object({
    name: z.literal("PowerDNS"),
    app: z.literal(AppConnectionProvider.PowerDns),
    methods: z.nativeEnum(PowerDnsConnectionMethod).array()
  })
  .describe(JSON.stringify({ title: APP_CONNECTION_NAME_MAP[AppConnectionProvider.PowerDns] }));
