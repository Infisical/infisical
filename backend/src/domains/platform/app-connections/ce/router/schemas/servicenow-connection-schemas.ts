import z from "zod";

import { AppConnections } from "../../models/app-connection-api-docs";
import { AppConnectionProvider } from "../../models/app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../models/app-connection-maps";
import { BaseAppConnectionSchema } from "../../models/app-connection-schemas";
import { ServiceNowConnectionMethod } from "../../models/providers/servicenow/servicenow-connection-enums";
import {
  ServiceNowConnectionBasicAuthCredentialsSchema,
  ValidateServiceNowConnectionCredentialsSchema
} from "../../models/providers/servicenow/servicenow-connection-schemas";
import {
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "./app-connection-schemas";

const BaseServiceNowConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.ServiceNow)
});

export const SanitizedServiceNowConnectionSchema = z.discriminatedUnion("method", [
  BaseServiceNowConnectionSchema.extend({
    method: z.literal(ServiceNowConnectionMethod.BasicAuth),
    credentials: ServiceNowConnectionBasicAuthCredentialsSchema.pick({ instanceUrl: true, username: true })
  }).describe(JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.ServiceNow]} (Basic Auth)` }))
]);

export const CreateServiceNowConnectionSchema = ValidateServiceNowConnectionCredentialsSchema.and(
  GenericCreateAppConnectionFieldsSchema(AppConnectionProvider.ServiceNow)
);

export const UpdateServiceNowConnectionSchema = z
  .object({
    credentials: ServiceNowConnectionBasicAuthCredentialsSchema.optional().describe(
      AppConnections.UPDATE(AppConnectionProvider.ServiceNow).credentials
    )
  })
  .and(GenericUpdateAppConnectionFieldsSchema(AppConnectionProvider.ServiceNow));

export const ServiceNowConnectionListItemSchema = z
  .object({
    name: z.literal("ServiceNow"),
    app: z.literal(AppConnectionProvider.ServiceNow),
    methods: z.nativeEnum(ServiceNowConnectionMethod).array()
  })
  .describe(JSON.stringify({ title: APP_CONNECTION_NAME_MAP[AppConnectionProvider.ServiceNow] }));
