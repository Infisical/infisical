import z from "zod";

import { AppConnections } from "../../app-connection-api-docs";
import { AppConnectionProvider } from "../../app-connection-enums";
import { BaseAppConnectionSchema } from "../../app-connection-schemas";
import { NorthflankConnectionMethod } from "./northflank-connection-enums";

export const NorthflankConnectionApiTokenCredentialsSchema = z.object({
  apiToken: z.string().trim().min(1, "API Token required").describe(AppConnections.CREDENTIALS.NORTHFLANK.apiToken)
});

export const BaseNorthflankConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.Northflank)
});

export const NorthflankConnectionSchema = BaseNorthflankConnectionSchema.extend({
  method: z.literal(NorthflankConnectionMethod.ApiToken),
  credentials: NorthflankConnectionApiTokenCredentialsSchema
});

export const ValidateNorthflankConnectionCredentialsSchema = z.discriminatedUnion("method", [
  z.object({
    method: z
      .literal(NorthflankConnectionMethod.ApiToken)
      .describe(AppConnections.CREATE(AppConnectionProvider.Northflank).method),
    credentials: NorthflankConnectionApiTokenCredentialsSchema.describe(
      AppConnections.CREATE(AppConnectionProvider.Northflank).credentials
    )
  })
]);
