import z from "zod";

import { AppConnections } from "../../app-connection-api-docs";
import { AppConnectionProvider } from "../../app-connection-enums";
import { BaseAppConnectionSchema } from "../../app-connection-schemas";
import { DaytonaConnectionMethod } from "./daytona-connection-enums";

export const DaytonaConnectionApiKeyCredentialsSchema = z.object({
  apiKey: z.string().trim().min(1, "API Key required").max(500).describe(AppConnections.CREDENTIALS.DAYTONA.apiKey)
});

// A Daytona API key is bound to one organization, so the organization is resolved during validation
// rather than supplied by the caller. It is stored on the connection and read back to tell whether
// two syncs write to the same organization.
export const DaytonaConnectionApiKeyStoredCredentialsSchema = DaytonaConnectionApiKeyCredentialsSchema.extend({
  organizationId: z.string().trim().min(1).max(255).describe(AppConnections.CREDENTIALS.DAYTONA.organizationId)
});

export const BaseDaytonaConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.Daytona)
});

export const DaytonaConnectionSchema = BaseDaytonaConnectionSchema.extend({
  method: z.literal(DaytonaConnectionMethod.ApiKey),
  credentials: DaytonaConnectionApiKeyStoredCredentialsSchema
});

export const ValidateDaytonaConnectionCredentialsSchema = z.discriminatedUnion("method", [
  z.object({
    method: z
      .literal(DaytonaConnectionMethod.ApiKey)
      .describe(AppConnections.CREATE(AppConnectionProvider.Daytona).method),
    credentials: DaytonaConnectionApiKeyCredentialsSchema.describe(
      AppConnections.CREATE(AppConnectionProvider.Daytona).credentials
    )
  })
]);
