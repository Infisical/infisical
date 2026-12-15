import z from "zod";

import { AppConnections } from "../../models/app-connection-api-docs";
import { AppConnectionProvider } from "../../models/app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../models/app-connection-maps";
import { BaseAppConnectionSchema } from "../../models/app-connection-schemas";
import { BitbucketConnectionMethod } from "../../models/providers/bitbucket/bitbucket-connection-enums";
import {
  BitbucketConnectionAccessTokenCredentialsSchema,
  ValidateBitbucketConnectionCredentialsSchema
} from "../../models/providers/bitbucket/bitbucket-connection-schemas";
import {
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "./app-connection-schemas";

const BaseBitbucketConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.Bitbucket)
});

export const SanitizedBitbucketConnectionSchema = z.discriminatedUnion("method", [
  BaseBitbucketConnectionSchema.extend({
    method: z.literal(BitbucketConnectionMethod.ApiToken),
    credentials: BitbucketConnectionAccessTokenCredentialsSchema.pick({
      email: true
    })
  }).describe(JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.Bitbucket]} (API Token)` }))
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
