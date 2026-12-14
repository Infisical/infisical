import z from "zod";

import { removeTrailingSlash } from "@app/lib/fn";

import { AppConnections } from "../../app-connection-api-docs";
import { AppConnectionProvider } from "../../app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../app-connection-maps";
import {
  BaseAppConnectionSchema,
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "../../app-connection-schemas";
import { ServiceNowConnectionMethod } from "./servicenow-connection-enums";

export const ServiceNowConnectionBasicAuthCredentialsSchema = z.object({
  instanceUrl: z
    .string()
    .trim()
    .max(512, "Instance URL cannot exceed 512 characters")
    .url("Invalid Instance URL")
    .refine((value) => value.startsWith("https://"), "Instance URL must use HTTPS")
    .refine((value) => {
      let url: URL;
      try {
        url = new URL(value);
      } catch {
        // zod runs refinements even after `.url()` fails, and `.url()` has already reported this value
        return true;
      }
      return (url.pathname === "" || url.pathname === "/") && !url.search && !url.hash;
    }, "Instance URL must be the base URL of your ServiceNow instance, without a path or query string")
    .transform(removeTrailingSlash)
    .describe(AppConnections.CREDENTIALS.SERVICENOW.instanceUrl),
  username: z
    .string()
    .trim()
    .min(1, "Username is required")
    .max(256, "Username cannot exceed 256 characters")
    .describe(AppConnections.CREDENTIALS.SERVICENOW.username),
  password: z
    .string()
    .trim()
    .min(1, "Password is required")
    .max(512, "Password cannot exceed 512 characters")
    .describe(AppConnections.CREDENTIALS.SERVICENOW.password)
});

const BaseServiceNowConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.ServiceNow)
});

export const ServiceNowConnectionSchema = BaseServiceNowConnectionSchema.extend({
  method: z.literal(ServiceNowConnectionMethod.BasicAuth),
  credentials: ServiceNowConnectionBasicAuthCredentialsSchema
});

export const SanitizedServiceNowConnectionSchema = z.discriminatedUnion("method", [
  BaseServiceNowConnectionSchema.extend({
    method: z.literal(ServiceNowConnectionMethod.BasicAuth),
    credentials: ServiceNowConnectionBasicAuthCredentialsSchema.pick({ instanceUrl: true, username: true })
  }).describe(JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.ServiceNow]} (Basic Auth)` }))
]);

export const ValidateServiceNowConnectionCredentialsSchema = z.discriminatedUnion("method", [
  z.object({
    method: z
      .literal(ServiceNowConnectionMethod.BasicAuth)
      .describe(AppConnections.CREATE(AppConnectionProvider.ServiceNow).method),
    credentials: ServiceNowConnectionBasicAuthCredentialsSchema.describe(
      AppConnections.CREATE(AppConnectionProvider.ServiceNow).credentials
    )
  })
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
