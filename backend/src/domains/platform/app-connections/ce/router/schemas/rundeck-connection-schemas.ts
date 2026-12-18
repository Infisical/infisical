import z from "zod";

import { AppConnections } from "../../models/app-connection-api-docs";
import { AppConnectionProvider } from "../../models/app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../models/app-connection-maps";
import { RundeckConnectionMethod } from "../../models/providers/rundeck/rundeck-connection-enums";
import {
  RundeckConnectionApiTokenCredentialsSchema,
  ValidateRundeckConnectionCredentialsSchema,
  BaseRundeckConnectionSchema
} from "../../models/providers/rundeck/rundeck-connection-schemas";
import {
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "./app-connection-schemas";

export const SanitizedRundeckConnectionSchema = z.discriminatedUnion("method", [
  BaseRundeckConnectionSchema.extend({
    method: z.literal(RundeckConnectionMethod.ApiToken),
    credentials: RundeckConnectionApiTokenCredentialsSchema.pick({ instanceUrl: true })
  }).describe(JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.Rundeck]} (API Token)` }))
]);

export const CreateRundeckConnectionSchema = ValidateRundeckConnectionCredentialsSchema.and(
  GenericCreateAppConnectionFieldsSchema(AppConnectionProvider.Rundeck)
);

export const UpdateRundeckConnectionSchema = z
  .object({
    credentials: RundeckConnectionApiTokenCredentialsSchema.optional().describe(
      AppConnections.UPDATE(AppConnectionProvider.Rundeck).credentials
    )
  })
  .and(GenericUpdateAppConnectionFieldsSchema(AppConnectionProvider.Rundeck));

export const RundeckConnectionListItemSchema = z
  .object({
    name: z.literal("Rundeck"),
    app: z.literal(AppConnectionProvider.Rundeck),
    methods: z.nativeEnum(RundeckConnectionMethod).array()
  })
  .describe(JSON.stringify({ title: APP_CONNECTION_NAME_MAP[AppConnectionProvider.Rundeck] }));
