import z from "zod";

import { AppConnections } from "../../app-connection-api-docs";
import { AppConnectionProvider } from "../../app-connection-enums";
import { BaseAppConnectionSchema } from "../../app-connection-schemas";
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

export const BaseBitbucketConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.Bitbucket)
});

export const BitbucketConnectionSchema = BaseBitbucketConnectionSchema.extend({
  method: z.literal(BitbucketConnectionMethod.ApiToken),
  credentials: BitbucketConnectionAccessTokenCredentialsSchema
});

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
