import z from "zod";

import { AppConnections } from "../../models/app-connection-api-docs";
import { AppConnectionProvider } from "../../models/app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../models/app-connection-maps";
import { BaseAppConnectionSchema } from "../../models/app-connection-schemas";
import { S3CompatibleConnectionMethod } from "../../models/providers/s3-compatible/s3-compatible-connection-enums";
import {
  S3CompatibleConnectionAccessKeyCredentialsSchema,
  ValidateS3CompatibleConnectionCredentialsSchema
} from "../../models/providers/s3-compatible/s3-compatible-connection-schemas";
import {
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "./app-connection-schemas";

const BaseS3CompatibleConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.S3Compatible)
});

export const SanitizedS3CompatibleConnectionSchema = z.discriminatedUnion("method", [
  BaseS3CompatibleConnectionSchema.extend({
    method: z.literal(S3CompatibleConnectionMethod.AccessKey),
    credentials: S3CompatibleConnectionAccessKeyCredentialsSchema.pick({
      endpoint: true,
      accessKeyId: true,
      region: true
    })
  }).describe(JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.S3Compatible]} (Access Key)` }))
]);

export const CreateS3CompatibleConnectionSchema = ValidateS3CompatibleConnectionCredentialsSchema.and(
  GenericCreateAppConnectionFieldsSchema(AppConnectionProvider.S3Compatible)
);

export const UpdateS3CompatibleConnectionSchema = z
  .object({
    credentials: S3CompatibleConnectionAccessKeyCredentialsSchema.optional().describe(
      AppConnections.UPDATE(AppConnectionProvider.S3Compatible).credentials
    )
  })
  .and(GenericUpdateAppConnectionFieldsSchema(AppConnectionProvider.S3Compatible));

export const S3CompatibleConnectionListItemSchema = z
  .object({
    name: z.literal("S3-Compatible Storage"),
    app: z.literal(AppConnectionProvider.S3Compatible),
    methods: z.nativeEnum(S3CompatibleConnectionMethod).array()
  })
  .describe(JSON.stringify({ title: APP_CONNECTION_NAME_MAP[AppConnectionProvider.S3Compatible] }));
