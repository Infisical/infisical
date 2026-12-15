import { z } from "zod";

import { AppConnections } from "../../models/app-connection-api-docs";
import { AppConnectionProvider } from "../../models/app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../models/app-connection-maps";
import { BaseAppConnectionSchema } from "../../models/app-connection-schemas";
import { Auth0ConnectionMethod } from "../../models/providers/auth0/auth0-connection-enums";
import {
  Auth0ConnectionClientCredentialsInputCredentialsSchema,
  ValidateAuth0ConnectionCredentialsSchema
} from "../../models/providers/auth0/auth0-connection-schemas";
import {
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "./app-connection-schemas";

const BaseAuth0ConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.Auth0)
});

export const SanitizedAuth0ConnectionSchema = z.discriminatedUnion("method", [
  BaseAuth0ConnectionSchema.extend({
    method: z.literal(Auth0ConnectionMethod.ClientCredentials),
    credentials: Auth0ConnectionClientCredentialsInputCredentialsSchema.pick({
      domain: true,
      clientId: true,
      audience: true
    })
  }).describe(JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.Auth0]} (Client Credentials)` }))
]);

export const CreateAuth0ConnectionSchema = ValidateAuth0ConnectionCredentialsSchema.and(
  GenericCreateAppConnectionFieldsSchema(AppConnectionProvider.Auth0)
);

export const UpdateAuth0ConnectionSchema = z
  .object({
    credentials: Auth0ConnectionClientCredentialsInputCredentialsSchema.optional().describe(
      AppConnections.UPDATE(AppConnectionProvider.Auth0).credentials
    )
  })
  .and(GenericUpdateAppConnectionFieldsSchema(AppConnectionProvider.Auth0));

export const Auth0ConnectionListItemSchema = z
  .object({
    name: z.literal("Auth0"),
    app: z.literal(AppConnectionProvider.Auth0),
    // the below is preferable but currently breaks with our zod to json schema parser
    // methods: z.tuple([z.literal(AwsConnectionMethod.ServicePrincipal), z.literal(AwsConnectionMethod.AccessKey)]),
    methods: z.nativeEnum(Auth0ConnectionMethod).array()
  })
  .describe(JSON.stringify({ title: APP_CONNECTION_NAME_MAP[AppConnectionProvider.Auth0] }));
