import { z } from "zod";

import { AppConnections } from "../../app-connection-api-docs";
import { AppConnectionProvider } from "../../app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../app-connection-maps";
import {
  BaseAppConnectionSchema,
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "../../app-connection-schemas";
import { DatabricksConnectionMethod, DatabricksConnectionScope } from "./databricks-connection-enums";

export const DatabricksConnectionServicePrincipalInputCredentialsSchema = z.object({
  clientId: z.string().trim().min(1, "Client ID required"),
  clientSecret: z.string().trim().min(1, "Client Secret required"),
  workspaceUrl: z.string().trim().url().min(1, "Workspace URL required"),
  scopes: z
    .nativeEnum(DatabricksConnectionScope)
    .array()
    .max(Object.values(DatabricksConnectionScope).length)
    .optional()
    .describe(AppConnections.CREDENTIALS.DATABRICKS.scopes)
});

const DatabricksConnectionServicePrincipalOutputCredentialsSchema = z
  .object({
    accessToken: z.string(),
    expiresAt: z.number()
  })
  .merge(DatabricksConnectionServicePrincipalInputCredentialsSchema);

const BaseDatabricksConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.Databricks)
});

export const DatabricksConnectionSchema = z.intersection(
  BaseDatabricksConnectionSchema,
  z.discriminatedUnion("method", [
    z.object({
      method: z.literal(DatabricksConnectionMethod.ServicePrincipal),
      credentials: DatabricksConnectionServicePrincipalOutputCredentialsSchema
    })
  ])
);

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

export const ValidateDatabricksConnectionCredentialsSchema = z.discriminatedUnion("method", [
  z.object({
    method: z
      .literal(DatabricksConnectionMethod.ServicePrincipal)
      .describe(AppConnections.CREATE(AppConnectionProvider.Databricks).method),
    credentials: DatabricksConnectionServicePrincipalInputCredentialsSchema.describe(
      AppConnections.CREATE(AppConnectionProvider.Databricks).credentials
    )
  })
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
