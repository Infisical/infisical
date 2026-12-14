import z from "zod";

import { AppConnections } from "../../app-connection-api-docs";
import { AppConnectionProvider } from "../../app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../app-connection-maps";
import {
  BaseAppConnectionSchema,
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "../../app-connection-schemas";
import { BitbucketConnectionMethod } from "./bitbucket-connection-enums";

export const BitbucketConnectionAccessTokenCredentialsSchema = z.object({
  apiToken: z
    .string()
    .trim()
    .min(1, "API Token required")
    .max(255)
    .describe(AppConnections.CREDENTIALS.BITBUCKET.apiToken),
  email: z
    .string()
    .email()
    .trim()
    .min(1, "Email required")
    .max(255)
    .describe(AppConnections.CREDENTIALS.BITBUCKET.email)
});

const BaseBitbucketConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.Bitbucket)
});

export const BitbucketConnectionSchema = BaseBitbucketConnectionSchema.extend({
  method: z.literal(BitbucketConnectionMethod.ApiToken),
  credentials: BitbucketConnectionAccessTokenCredentialsSchema
});

export const SanitizedBitbucketConnectionSchema = z.discriminatedUnion("method", [
  BaseBitbucketConnectionSchema.extend({
    method: z.literal(BitbucketConnectionMethod.ApiToken),
    credentials: BitbucketConnectionAccessTokenCredentialsSchema.pick({
      email: true
    })
  }).describe(JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.Bitbucket]} (API Token)` }))
]);

export const ValidateBitbucketConnectionCredentialsSchema = z.discriminatedUnion("method", [
  z.object({
    method: z
      .literal(BitbucketConnectionMethod.ApiToken)
      .describe(AppConnections.CREATE(AppConnectionProvider.Bitbucket).method),
    credentials: BitbucketConnectionAccessTokenCredentialsSchema.describe(
      AppConnections.CREATE(AppConnectionProvider.Bitbucket).credentials
    )
  })
]);

export const CreateBitbucketConnectionSchema = ValidateBitbucketConnectionCredentialsSchema.and(
  GenericCreateAppConnectionFieldsSchema(AppConnectionProvider.Bitbucket)
);

export const UpdateBitbucketConnectionSchema = z
  .object({
    credentials: BitbucketConnectionAccessTokenCredentialsSchema.optional().describe(
      AppConnections.UPDATE(AppConnectionProvider.Bitbucket).credentials
    )
  })
  .and(GenericUpdateAppConnectionFieldsSchema(AppConnectionProvider.Bitbucket));

export const BitbucketConnectionListItemSchema = z
  .object({
    name: z.literal("Bitbucket"),
    app: z.literal(AppConnectionProvider.Bitbucket),
    methods: z.nativeEnum(BitbucketConnectionMethod).array()
  })
  .describe(JSON.stringify({ title: APP_CONNECTION_NAME_MAP[AppConnectionProvider.Bitbucket] }));
