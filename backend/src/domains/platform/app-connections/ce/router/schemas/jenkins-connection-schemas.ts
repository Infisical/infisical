import z from "zod";

import { AppConnections } from "../../models/app-connection-api-docs";
import { AppConnectionProvider } from "../../models/app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../models/app-connection-maps";
import { BaseAppConnectionSchema } from "../../models/app-connection-schemas";
import { JenkinsConnectionMethod } from "../../models/providers/jenkins/jenkins-connection-enums";
import {
  JenkinsConnectionApiTokenCredentialsSchema,
  ValidateJenkinsConnectionCredentialsSchema
} from "../../models/providers/jenkins/jenkins-connection-schemas";
import {
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "./app-connection-schemas";

const BaseJenkinsConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.Jenkins)
});

export const SanitizedJenkinsConnectionSchema = z.discriminatedUnion("method", [
  BaseJenkinsConnectionSchema.extend({
    method: z.literal(JenkinsConnectionMethod.ApiToken),
    credentials: JenkinsConnectionApiTokenCredentialsSchema.pick({ instanceUrl: true, username: true })
  }).describe(JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.Jenkins]} (API Token)` }))
]);

export const CreateJenkinsConnectionSchema = ValidateJenkinsConnectionCredentialsSchema.and(
  GenericCreateAppConnectionFieldsSchema(AppConnectionProvider.Jenkins, { supportsGateways: true })
);

export const UpdateJenkinsConnectionSchema = z
  .object({
    credentials: JenkinsConnectionApiTokenCredentialsSchema.optional().describe(
      AppConnections.UPDATE(AppConnectionProvider.Jenkins).credentials
    )
  })
  .and(GenericUpdateAppConnectionFieldsSchema(AppConnectionProvider.Jenkins, { supportsGateways: true }));

export const JenkinsConnectionListItemSchema = z
  .object({
    name: z.literal("Jenkins"),
    app: z.literal(AppConnectionProvider.Jenkins),
    methods: z.nativeEnum(JenkinsConnectionMethod).array()
  })
  .describe(JSON.stringify({ title: APP_CONNECTION_NAME_MAP[AppConnectionProvider.Jenkins] }));
