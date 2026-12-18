import z from "zod";

import { AppConnections } from "../../app-connection-api-docs";
import { AppConnectionProvider } from "../../app-connection-enums";
import { BaseAppConnectionSchema } from "../../app-connection-schemas";
import { QoveryConnectionMethod } from "./qovery-connection-enums";

export const QoveryConnectionAccessTokenCredentialsSchema = z.object({
  accessToken: z
    .string()
    .trim()
    .min(1, "Project Access Token required")
    .describe(AppConnections.CREDENTIALS.QOVERY.accessToken)
});

export const BaseQoveryConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.Qovery)
});

export const QoveryConnectionSchema = z.discriminatedUnion("method", [
  BaseQoveryConnectionSchema.extend({
    method: z.literal(QoveryConnectionMethod.AccessToken),
    credentials: QoveryConnectionAccessTokenCredentialsSchema
  })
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
