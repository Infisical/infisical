import z from "zod";

import { AppConnections } from "../../models/app-connection-api-docs";
import { AppConnectionProvider } from "../../models/app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../models/app-connection-maps";
import { BaseAppConnectionSchema } from "../../models/app-connection-schemas";
import { DNSMadeEasyConnectionMethod } from "../../models/providers/dns-made-easy/dns-made-easy-connection-enum";
import {
  DNSMadeEasyConnectionApiKeyCredentialsSchema,
  ValidateDNSMadeEasyConnectionCredentialsSchema
} from "../../models/providers/dns-made-easy/dns-made-easy-connection-schema";
import {
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "./app-connection-schemas";

const BaseDNSMadeEasyConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.DNSMadeEasy)
});

export const SanitizedDNSMadeEasyConnectionSchema = z.discriminatedUnion("method", [
  BaseDNSMadeEasyConnectionSchema.extend({
    method: z.literal(DNSMadeEasyConnectionMethod.APIKeySecret),
    credentials: DNSMadeEasyConnectionApiKeyCredentialsSchema.pick({ apiKey: true })
  }).describe(JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.DNSMadeEasy]} (API Key)` }))
]);

export const CreateDNSMadeEasyConnectionSchema = ValidateDNSMadeEasyConnectionCredentialsSchema.and(
  GenericCreateAppConnectionFieldsSchema(AppConnectionProvider.DNSMadeEasy)
);

export const UpdateDNSMadeEasyConnectionSchema = z
  .object({
    credentials: DNSMadeEasyConnectionApiKeyCredentialsSchema.optional().describe(
      AppConnections.UPDATE(AppConnectionProvider.DNSMadeEasy).credentials
    )
  })
  .and(GenericUpdateAppConnectionFieldsSchema(AppConnectionProvider.DNSMadeEasy));

export const DNSMadeEasyConnectionListItemSchema = z
  .object({
    name: z.literal("DNS Made Easy"),
    app: z.literal(AppConnectionProvider.DNSMadeEasy),
    methods: z.nativeEnum(DNSMadeEasyConnectionMethod).array()
  })
  .describe(JSON.stringify({ title: APP_CONNECTION_NAME_MAP[AppConnectionProvider.DNSMadeEasy] }));
