import { z } from "zod";

import { AppConnections } from "../../app-connection-api-docs";
import { AppConnectionProvider } from "../../app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../app-connection-maps";
import {
  BaseAppConnectionSchema,
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "../../app-connection-schemas";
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

export const CreateMicrosoftIntuneConnectionSchema = ValidateMicrosoftIntuneConnectionCredentialsSchema.and(
  GenericCreateAppConnectionFieldsSchema(AppConnectionProvider.MicrosoftIntune)
);

export const UpdateMicrosoftIntuneConnectionSchema = z
  .object({
    credentials: MicrosoftIntuneConnectionClientSecretInputCredentialsSchema.optional().describe(
      AppConnections.UPDATE(AppConnectionProvider.MicrosoftIntune).credentials
    )
  })
  .and(GenericUpdateAppConnectionFieldsSchema(AppConnectionProvider.MicrosoftIntune));

const BaseMicrosoftIntuneConnectionSchema = BaseAppConnectionSchema.extend({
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

export const SanitizedMicrosoftIntuneConnectionSchema = z.discriminatedUnion("method", [
  BaseMicrosoftIntuneConnectionSchema.extend({
    method: z.literal(MicrosoftIntuneConnectionMethod.ClientSecret),
    credentials: MicrosoftIntuneConnectionClientSecretOutputCredentialsSchema.pick({
      tenantId: true,
      clientId: true
    })
  }).describe(
    JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.MicrosoftIntune]} (Client Secret)` })
  )
]);

export const MicrosoftIntuneConnectionListItemSchema = z
  .object({
    name: z.literal("Microsoft Intune"),
    app: z.literal(AppConnectionProvider.MicrosoftIntune),
    methods: z.nativeEnum(MicrosoftIntuneConnectionMethod).array()
  })
  .describe(JSON.stringify({ title: APP_CONNECTION_NAME_MAP[AppConnectionProvider.MicrosoftIntune] }));
