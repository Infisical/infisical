import z from "zod";

import { AppConnections } from "../../app-connection-api-docs";
import { AppConnectionProvider } from "../../app-connection-enums";
import { BaseAppConnectionSchema } from "../../app-connection-schemas";
import { OnaConnectionMethod } from "./ona-connection-enums";

export const OnaConnectionPersonalAccessTokenCredentialsSchema = z.object({
  personalAccessToken: z
    .string()
    .trim()
    .min(1, "Personal Access Token required")
    .describe(AppConnections.CREDENTIALS.ONA.personalAccessToken)
});

export const BaseOnaConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.Ona)
});

export const OnaConnectionSchema = BaseOnaConnectionSchema.extend({
  method: z.literal(OnaConnectionMethod.PersonalAccessToken),
  credentials: OnaConnectionPersonalAccessTokenCredentialsSchema
});

export const ValidateOnaConnectionCredentialsSchema = z.discriminatedUnion("method", [
  z.object({
    method: z
      .literal(OnaConnectionMethod.PersonalAccessToken)
      .describe(AppConnections.CREATE(AppConnectionProvider.Ona).method),
    credentials: OnaConnectionPersonalAccessTokenCredentialsSchema.describe(
      AppConnections.CREATE(AppConnectionProvider.Ona).credentials
    )
  })
]);
