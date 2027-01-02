import z from "zod";

import { AppConnections } from "../../app-connection-api-docs";
import { AppConnectionProvider } from "../../app-connection-enums";
import { BaseAppConnectionSchema } from "../../app-connection-schemas";
import { DenoDeployConnectionMethod } from "./deno-deploy-connection-enums";

export const DenoDeployConnectionAccessTokenCredentialsSchema = z.object({
  accessToken: z
    .string()
    .trim()
    .min(1, "Access Token required")
    .max(500)
    .startsWith("ddo_", "Token must start with 'ddo_'")
    .describe(AppConnections.CREDENTIALS.DENO_DEPLOY.accessToken),
  organizationId: z
    .string()
    .trim()
    .max(255)
    .optional()
    .transform((value) => (value === "" ? undefined : value))
    .describe(AppConnections.CREDENTIALS.DENO_DEPLOY.organizationId)
});

export const BaseDenoDeployConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.DenoDeploy)
});

export const DenoDeployConnectionSchema = BaseDenoDeployConnectionSchema.extend({
  method: z.literal(DenoDeployConnectionMethod.AccessToken),
  credentials: DenoDeployConnectionAccessTokenCredentialsSchema
});

export const ValidateDenoDeployConnectionCredentialsSchema = z.discriminatedUnion("method", [
  z.object({
    method: z
      .literal(DenoDeployConnectionMethod.AccessToken)
      .describe(AppConnections.CREATE(AppConnectionProvider.DenoDeploy).method),
    credentials: DenoDeployConnectionAccessTokenCredentialsSchema.describe(
      AppConnections.CREATE(AppConnectionProvider.DenoDeploy).credentials
    )
  })
]);
