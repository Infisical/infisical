import { z } from "zod";

import { AppConnections } from "../../app-connection-api-docs";
import { AppConnectionProvider } from "../../app-connection-enums";
import { BaseAppConnectionSchema } from "../../app-connection-schemas";
import { SalesforceConnectionMethod } from "./salesforce-connection-enums";

export const SalesforceConnectionClientCredentialsCredentialsSchema = z.object({
  instanceUrl: z
    .string()
    .trim()
    .min(1, "Instance URL required")
    .describe(AppConnections.CREDENTIALS.SALESFORCE_CONNECTION.instanceUrl),
  consumerKey: z
    .string()
    .trim()
    .min(1, "Consumer Key required")
    .describe(AppConnections.CREDENTIALS.SALESFORCE_CONNECTION.consumerKey),
  consumerSecret: z
    .string()
    .trim()
    .min(1, "Consumer Secret required")
    .describe(AppConnections.CREDENTIALS.SALESFORCE_CONNECTION.consumerSecret)
});

export const BaseSalesforceConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.Salesforce)
});

export const SalesforceConnectionSchema = z.intersection(
  BaseSalesforceConnectionSchema,
  z.discriminatedUnion("method", [
    z.object({
      method: z.literal(SalesforceConnectionMethod.ClientCredentials),
      credentials: SalesforceConnectionClientCredentialsCredentialsSchema
    })
  ])
);

export const ValidateSalesforceConnectionCredentialsSchema = z.discriminatedUnion("method", [
  z.object({
    method: z
      .literal(SalesforceConnectionMethod.ClientCredentials)
      .describe(AppConnections.CREATE(AppConnectionProvider.Salesforce).method),
    credentials: SalesforceConnectionClientCredentialsCredentialsSchema.describe(
      AppConnections.CREATE(AppConnectionProvider.Salesforce).credentials
    )
  })
]);
