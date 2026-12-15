import { z } from "zod";

import { AppConnections } from "../../models/app-connection-api-docs";
import { AppConnectionProvider } from "../../models/app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../models/app-connection-maps";
import { BaseAppConnectionSchema } from "../../models/app-connection-schemas";
import { MicrosoftIntuneConnectionMethod } from "../../models/providers/microsoft-intune/microsoft-intune-connection-enums";
import {
  MicrosoftIntuneConnectionClientSecretInputCredentialsSchema,
  MicrosoftIntuneConnectionClientSecretOutputCredentialsSchema,
  ValidateMicrosoftIntuneConnectionCredentialsSchema
} from "../../models/providers/microsoft-intune/microsoft-intune-connection-schemas";
import {
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "./app-connection-schemas";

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
