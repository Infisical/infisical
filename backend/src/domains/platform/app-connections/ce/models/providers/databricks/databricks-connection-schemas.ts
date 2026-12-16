import { z } from "zod";

import { AppConnections } from "../../app-connection-api-docs";
import { AppConnectionProvider } from "../../app-connection-enums";
import { BaseAppConnectionSchema } from "../../app-connection-schemas";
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

export const DatabricksConnectionServicePrincipalOutputCredentialsSchema = z
  .object({
    accessToken: z.string(),
    expiresAt: z.number()
  })
  .merge(DatabricksConnectionServicePrincipalInputCredentialsSchema);

export const BaseDatabricksConnectionSchema = BaseAppConnectionSchema.extend({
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
