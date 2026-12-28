import { z } from "zod";

import { AppConnections } from "../../app-connection-api-docs";
import { AppConnectionProvider } from "../../app-connection-enums";
import { BaseAppConnectionSchema } from "../../app-connection-schemas";
import { MicrosoftIntuneConnectionMethod } from "./microsoft-intune-connection-enums";

export const MicrosoftIntuneConnectionClientSecretInputCredentialsSchema = z.object({
  tenantId: z.string().uuid().trim().min(1, "Tenant ID required"),
  clientId: z.string().uuid().trim().min(1, "Client ID required"),
  clientSecret: z.string().trim().min(1, "Client Secret required")
});

export const MicrosoftIntuneConnectionClientSecretOutputCredentialsSchema = z.object({
  tenantId: z.string(),
  clientId: z.string(),
  clientSecret: z.string()
});

export const ValidateMicrosoftIntuneConnectionCredentialsSchema = z.discriminatedUnion("method", [
  z.object({
    method: z
      .literal(MicrosoftIntuneConnectionMethod.ClientSecret)
      .describe(AppConnections.CREATE(AppConnectionProvider.MicrosoftIntune).method),
    credentials: MicrosoftIntuneConnectionClientSecretInputCredentialsSchema.describe(
      AppConnections.CREATE(AppConnectionProvider.MicrosoftIntune).credentials
    )
  })
]);

export const BaseMicrosoftIntuneConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.MicrosoftIntune)
});

export const MicrosoftIntuneConnectionSchema = z.intersection(
  BaseMicrosoftIntuneConnectionSchema,
  z.discriminatedUnion("method", [
    z.object({
      method: z.literal(MicrosoftIntuneConnectionMethod.ClientSecret),
      credentials: MicrosoftIntuneConnectionClientSecretOutputCredentialsSchema
    })
  ])
);
