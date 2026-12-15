import z from "zod";

import { AppConnections } from "../../models/app-connection-api-docs";
import { AppConnectionProvider } from "../../models/app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../models/app-connection-maps";
import { BaseAppConnectionSchema } from "../../models/app-connection-schemas";
import { JiraConnectionMethod } from "../../models/providers/jira/jira-connection-enums";
import {
  JiraConnectionApiTokenCredentialsSchema,
  JiraConnectionPersonalAccessTokenCredentialsSchema,
  ValidateJiraConnectionCredentialsSchema
} from "../../models/providers/jira/jira-connection-schemas";
import {
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "./app-connection-schemas";

const BaseJiraConnectionSchema = BaseAppConnectionSchema.extend({ app: z.literal(AppConnectionProvider.Jira) });

export const SanitizedJiraConnectionSchema = z.discriminatedUnion("method", [
  BaseJiraConnectionSchema.extend({
    method: z.literal(JiraConnectionMethod.ApiToken),
    credentials: JiraConnectionApiTokenCredentialsSchema.pick({
      instanceUrl: true,
      email: true
    })
  }).describe(JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.Jira]} (API Token)` })),
  BaseJiraConnectionSchema.extend({
    method: z.literal(JiraConnectionMethod.PersonalAccessToken),
    credentials: JiraConnectionPersonalAccessTokenCredentialsSchema.pick({
      instanceUrl: true,
      sslRejectUnauthorized: true,
      sslCertificate: true
    })
  }).describe(
    JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.Jira]} (Personal Access Token)` })
  )
]);

export const CreateJiraConnectionSchema = ValidateJiraConnectionCredentialsSchema.and(
  GenericCreateAppConnectionFieldsSchema(AppConnectionProvider.Jira, { supportsGateways: true })
);

export const UpdateJiraConnectionSchema = z
  .object({
    credentials: z
      .union([JiraConnectionApiTokenCredentialsSchema, JiraConnectionPersonalAccessTokenCredentialsSchema])
      .optional()
      .describe(AppConnections.UPDATE(AppConnectionProvider.Jira).credentials)
  })
  .and(GenericUpdateAppConnectionFieldsSchema(AppConnectionProvider.Jira, { supportsGateways: true }));

export const JiraConnectionListItemSchema = z
  .object({
    name: z.literal("Jira"),
    app: z.literal(AppConnectionProvider.Jira),
    methods: z.nativeEnum(JiraConnectionMethod).array()
  })
  .describe(JSON.stringify({ title: APP_CONNECTION_NAME_MAP[AppConnectionProvider.Jira] }));
