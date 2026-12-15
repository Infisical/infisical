import { z } from "zod";

import { AppConnections } from "../../models/app-connection-api-docs";
import { AppConnectionProvider } from "../../models/app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../models/app-connection-maps";
import { BaseAppConnectionSchema } from "../../models/app-connection-schemas";
import { AwsConnectionMethod } from "../../models/providers/aws/aws-connection-enums";
import {
  AwsConnectionAssumeRoleCredentialsSchema,
  AwsConnectionAccessTokenCredentialsSchema,
  ValidateAwsConnectionCredentialsSchema
} from "../../models/providers/aws/aws-connection-schemas";
import {
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "./app-connection-schemas";

const BaseAwsConnectionSchema = BaseAppConnectionSchema.extend({ app: z.literal(AppConnectionProvider.AWS) });

export const SanitizedAwsConnectionSchema = z.discriminatedUnion("method", [
  BaseAwsConnectionSchema.extend({
    method: z.literal(AwsConnectionMethod.AssumeRole),
    credentials: AwsConnectionAssumeRoleCredentialsSchema.pick({ stsEndpoint: true })
  }).describe(JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.AWS]} (Assume Role)` })),
  BaseAwsConnectionSchema.extend({
    method: z.literal(AwsConnectionMethod.AccessKey),
    credentials: AwsConnectionAccessTokenCredentialsSchema.pick({ accessKeyId: true })
  }).describe(JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.AWS]} (Access Key)` }))
]);

export const CreateAwsConnectionSchema = ValidateAwsConnectionCredentialsSchema.and(
  GenericCreateAppConnectionFieldsSchema(AppConnectionProvider.AWS)
);

export const UpdateAwsConnectionSchema = z
  .object({
    credentials: z
      .union([AwsConnectionAccessTokenCredentialsSchema, AwsConnectionAssumeRoleCredentialsSchema])
      .optional()
      .describe(AppConnections.UPDATE(AppConnectionProvider.AWS).credentials)
  })
  .and(GenericUpdateAppConnectionFieldsSchema(AppConnectionProvider.AWS));

export const AwsConnectionListItemSchema = z
  .object({
    name: z.literal("AWS"),
    app: z.literal(AppConnectionProvider.AWS),
    // the below is preferable but currently breaks with our zod to json schema parser
    // methods: z.tuple([z.literal(AwsConnectionMethod.AssumeRole), z.literal(AwsConnectionMethod.AccessKey)]),
    methods: z.nativeEnum(AwsConnectionMethod).array(),
    accessKeyId: z.string().optional()
  })
  .describe(JSON.stringify({ title: APP_CONNECTION_NAME_MAP[AppConnectionProvider.AWS] }));
