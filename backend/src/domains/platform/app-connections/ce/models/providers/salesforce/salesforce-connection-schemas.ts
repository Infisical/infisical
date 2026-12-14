import { z } from "zod";

import { AppConnections } from "../../app-connection-api-docs";
import { AppConnectionProvider } from "../../app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../app-connection-maps";
import {
  BaseAppConnectionSchema,
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "../../app-connection-schemas";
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

const BaseSalesforceConnectionSchema = BaseAppConnectionSchema.extend({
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

export const SanitizedSalesforceConnectionSchema = z.discriminatedUnion("method", [
  BaseSalesforceConnectionSchema.extend({
    method: z.literal(SalesforceConnectionMethod.ClientCredentials),
    credentials: SalesforceConnectionClientCredentialsCredentialsSchema.pick({
      instanceUrl: true
    })
  }).describe(
    JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.Salesforce]} (Client Credentials)` })
  )
]);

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

export const CreateSalesforceConnectionSchema = ValidateSalesforceConnectionCredentialsSchema.and(
  GenericCreateAppConnectionFieldsSchema(AppConnectionProvider.Salesforce)
);

export const UpdateSalesforceConnectionSchema = z
  .object({
    credentials: SalesforceConnectionClientCredentialsCredentialsSchema.optional().describe(
      AppConnections.UPDATE(AppConnectionProvider.Salesforce).credentials
    )
  })
  .and(GenericUpdateAppConnectionFieldsSchema(AppConnectionProvider.Salesforce));

export const SalesforceConnectionListItemSchema = z
  .object({
    name: z.literal("Salesforce"),
    app: z.literal(AppConnectionProvider.Salesforce),
    methods: z.nativeEnum(SalesforceConnectionMethod).array()
  })
  .describe(JSON.stringify({ title: APP_CONNECTION_NAME_MAP[AppConnectionProvider.Salesforce] }));
