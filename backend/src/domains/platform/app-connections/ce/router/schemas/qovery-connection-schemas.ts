import z from "zod";

import { AppConnections } from "../../models/app-connection-api-docs";
import { AppConnectionProvider } from "../../models/app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../models/app-connection-maps";
import { BaseAppConnectionSchema } from "../../models/app-connection-schemas";
import { QoveryConnectionMethod } from "../../models/providers/qovery/qovery-connection-enums";
import {
  QoveryConnectionAccessTokenCredentialsSchema,
  ValidateQoveryConnectionCredentialsSchema
} from "../../models/providers/qovery/qovery-connection-schemas";
import {
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "./app-connection-schemas";

const BaseQoveryConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.Qovery)
});

export const SanitizedQoveryConnectionSchema = z.discriminatedUnion("method", [
  BaseQoveryConnectionSchema.extend({
    method: z.literal(QoveryConnectionMethod.AccessToken),
    credentials: QoveryConnectionAccessTokenCredentialsSchema.pick({})
  }).describe(JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.Qovery]} (Access Token)` }))
]);

export const CreateQoveryConnectionSchema = ValidateQoveryConnectionCredentialsSchema.and(
  GenericCreateAppConnectionFieldsSchema(AppConnectionProvider.Qovery)
);

export const UpdateQoveryConnectionSchema = z
  .object({
    credentials: QoveryConnectionAccessTokenCredentialsSchema.optional().describe(
      AppConnections.UPDATE(AppConnectionProvider.Qovery).credentials
    )
  })
  .and(GenericUpdateAppConnectionFieldsSchema(AppConnectionProvider.Qovery));

export const QoveryConnectionListItemSchema = z
  .object({
    name: z.literal("Qovery"),
    app: z.literal(AppConnectionProvider.Qovery),
    methods: z.nativeEnum(QoveryConnectionMethod).array()
  })
  .describe(JSON.stringify({ title: APP_CONNECTION_NAME_MAP[AppConnectionProvider.Qovery] }));
