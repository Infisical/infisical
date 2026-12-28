import z from "zod";

import { AppConnections } from "../../app-connection-api-docs";
import { AppConnectionProvider } from "../../app-connection-enums";
import { BaseAppConnectionSchema } from "../../app-connection-schemas";
import { DNSMadeEasyConnectionMethod } from "./dns-made-easy-connection-enum";

export const DNSMadeEasyConnectionApiKeyCredentialsSchema = z.object({
  apiKey: z.string().trim().min(1, "API key required").max(256, "API key cannot exceed 256 characters"),
  secretKey: z.string().trim().min(1, "Secret key required").max(256, "Secret key cannot exceed 256 characters")
});

export const BaseDNSMadeEasyConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.DNSMadeEasy)
});

export const DNSMadeEasyConnectionSchema = BaseDNSMadeEasyConnectionSchema.extend({
  method: z.literal(DNSMadeEasyConnectionMethod.APIKeySecret),
  credentials: DNSMadeEasyConnectionApiKeyCredentialsSchema
});

export const ValidateDNSMadeEasyConnectionCredentialsSchema = z.discriminatedUnion("method", [
  z.object({
    method: z
      .literal(DNSMadeEasyConnectionMethod.APIKeySecret)
      .describe(AppConnections.CREATE(AppConnectionProvider.DNSMadeEasy).method),
    credentials: DNSMadeEasyConnectionApiKeyCredentialsSchema.describe(
      AppConnections.CREATE(AppConnectionProvider.DNSMadeEasy).credentials
    )
  })
]);
