import z from "zod";

import { AppConnections } from "../../app-connection-api-docs";
import { AppConnectionProvider } from "../../app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../app-connection-maps";
import {
  BaseAppConnectionSchema,
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "../../app-connection-schemas";
import { QoveryConnectionMethod } from "./qovery-connection-enums";

export const QoveryConnectionAccessTokenCredentialsSchema = z.object({
  accessToken: z
    .string()
    .trim()
    .min(1, "Project Access Token required")
    .describe(AppConnections.CREDENTIALS.QOVERY.accessToken)
});

const BaseQoveryConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.Qovery)
});

export const QoveryConnectionSchema = z.discriminatedUnion("method", [
  BaseQoveryConnectionSchema.extend({
    method: z.literal(QoveryConnectionMethod.AccessToken),
    credentials: QoveryConnectionAccessTokenCredentialsSchema
  })
]);

export const SanitizedQoveryConnectionSchema = z.discriminatedUnion("method", [
  BaseQoveryConnectionSchema.extend({
    method: z.literal(QoveryConnectionMethod.AccessToken),
    credentials: QoveryConnectionAccessTokenCredentialsSchema.pick({})
  }).describe(JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.Qovery]} (Access Token)` }))
]);

export const ValidateQoveryConnectionCredentialsSchema = z.discriminatedUnion("method", [
  z.object({
    method: z
      .literal(QoveryConnectionMethod.AccessToken)
      .describe(AppConnections.CREATE(AppConnectionProvider.Qovery).method),
    credentials: QoveryConnectionAccessTokenCredentialsSchema.describe(
      AppConnections.CREATE(AppConnectionProvider.Qovery).credentials
    )
  })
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
