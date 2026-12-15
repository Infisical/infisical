import z from "zod";

import { AppConnections } from "../../models/app-connection-api-docs";
import { AppConnectionProvider } from "../../models/app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../models/app-connection-maps";
import { BaseAppConnectionSchema } from "../../models/app-connection-schemas";
import { DbtConnectionMethod } from "../../models/providers/dbt/dbt-connection-constants";
import {
  DbtConnectionMethodSchema,
  DbtConnectionApiTokenCredentialsSchema,
  ValidateDbtConnectionCredentialsSchema
} from "../../models/providers/dbt/dbt-connection-schemas";
import {
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "./app-connection-schemas";

const BaseDbtConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.Dbt)
});

export const SanitizedDbtConnectionSchema = z.discriminatedUnion("method", [
  BaseDbtConnectionSchema.extend({
    method: DbtConnectionMethodSchema,
    credentials: DbtConnectionApiTokenCredentialsSchema.pick({ instanceUrl: true, accountId: true })
  }).describe(JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.Dbt]} (API Token)` }))
]);

export const CreateDbtConnectionSchema = ValidateDbtConnectionCredentialsSchema.and(
  GenericCreateAppConnectionFieldsSchema(AppConnectionProvider.Dbt)
);

export const UpdateDbtConnectionSchema = z
  .object({
    credentials: DbtConnectionApiTokenCredentialsSchema.optional().describe(
      AppConnections.UPDATE(AppConnectionProvider.Dbt).credentials
    )
  })
  .and(GenericUpdateAppConnectionFieldsSchema(AppConnectionProvider.Dbt));

export const DbtConnectionListItemSchema = z
  .object({
    name: z.literal("DBT"),
    app: z.literal(AppConnectionProvider.Dbt),
    methods: z.nativeEnum(DbtConnectionMethod).array()
  })
  .describe(JSON.stringify({ title: APP_CONNECTION_NAME_MAP[AppConnectionProvider.Dbt] }));
