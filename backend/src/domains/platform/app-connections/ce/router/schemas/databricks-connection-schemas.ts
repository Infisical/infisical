import { z } from "zod";

import { AppConnections } from "../../models/app-connection-api-docs";
import { AppConnectionProvider } from "../../models/app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../models/app-connection-maps";
import { BaseAppConnectionSchema } from "../../models/app-connection-schemas";
import { DatabricksConnectionMethod } from "../../models/providers/databricks/databricks-connection-enums";
import {
  DatabricksConnectionServicePrincipalInputCredentialsSchema,
  DatabricksConnectionServicePrincipalOutputCredentialsSchema,
  ValidateDatabricksConnectionCredentialsSchema
} from "../../models/providers/databricks/databricks-connection-schemas";
import {
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "./app-connection-schemas";

const BaseDatabricksConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.Databricks)
});

export const SanitizedDatabricksConnectionSchema = z.discriminatedUnion("method", [
  BaseDatabricksConnectionSchema.extend({
    method: z.literal(DatabricksConnectionMethod.ServicePrincipal),
    credentials: DatabricksConnectionServicePrincipalOutputCredentialsSchema.pick({
      clientId: true,
      workspaceUrl: true,
      scopes: true
    })
  }).describe(
    JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.Databricks]} (Service Principal)` })
  )
]);

export const CreateDatabricksConnectionSchema = ValidateDatabricksConnectionCredentialsSchema.and(
  GenericCreateAppConnectionFieldsSchema(AppConnectionProvider.Databricks, { supportsGateways: true })
);

export const UpdateDatabricksConnectionSchema = z
  .object({
    credentials: DatabricksConnectionServicePrincipalInputCredentialsSchema.optional().describe(
      AppConnections.UPDATE(AppConnectionProvider.Databricks).credentials
    )
  })
  .and(GenericUpdateAppConnectionFieldsSchema(AppConnectionProvider.Databricks, { supportsGateways: true }));

export const DatabricksConnectionListItemSchema = z
  .object({
    name: z.literal("Databricks"),
    app: z.literal(AppConnectionProvider.Databricks),
    // the below is preferable but currently breaks with our zod to json schema parser
    // methods: z.tuple([z.literal(AwsConnectionMethod.ServicePrincipal), z.literal(AwsConnectionMethod.AccessKey)]),
    methods: z.nativeEnum(DatabricksConnectionMethod).array()
  })
  .describe(JSON.stringify({ title: APP_CONNECTION_NAME_MAP[AppConnectionProvider.Databricks] }));
