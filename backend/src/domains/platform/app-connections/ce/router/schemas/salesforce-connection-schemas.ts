import { z } from "zod";

import { AppConnections } from "../../models/app-connection-api-docs";
import { AppConnectionProvider } from "../../models/app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../models/app-connection-maps";
import { SalesforceConnectionMethod } from "../../models/providers/salesforce/salesforce-connection-enums";
import {
  SalesforceConnectionClientCredentialsCredentialsSchema,
  ValidateSalesforceConnectionCredentialsSchema,
  BaseSalesforceConnectionSchema
} from "../../models/providers/salesforce/salesforce-connection-schemas";
import {
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "./app-connection-schemas";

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
