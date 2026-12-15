import z from "zod";

import { AppConnections } from "../../models/app-connection-api-docs";
import { AppConnectionProvider } from "../../models/app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../models/app-connection-maps";
import { BaseAppConnectionSchema } from "../../models/app-connection-schemas";
import { OktaConnectionMethod } from "../../models/providers/okta/okta-connection-enums";
import {
  OktaConnectionApiTokenCredentialsSchema,
  ValidateOktaConnectionCredentialsSchema
} from "../../models/providers/okta/okta-connection-schemas";
import {
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "./app-connection-schemas";

const BaseOktaConnectionSchema = BaseAppConnectionSchema.extend({ app: z.literal(AppConnectionProvider.Okta) });

export const SanitizedOktaConnectionSchema = z.discriminatedUnion("method", [
  BaseOktaConnectionSchema.extend({
    method: z.literal(OktaConnectionMethod.ApiToken),
    credentials: OktaConnectionApiTokenCredentialsSchema.pick({
      instanceUrl: true
    })
  }).describe(JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.Okta]} (API Token)` }))
]);

export const CreateOktaConnectionSchema = ValidateOktaConnectionCredentialsSchema.and(
  GenericCreateAppConnectionFieldsSchema(AppConnectionProvider.Okta)
);

export const UpdateOktaConnectionSchema = z
  .object({
    credentials: OktaConnectionApiTokenCredentialsSchema.optional().describe(
      AppConnections.UPDATE(AppConnectionProvider.Okta).credentials
    )
  })
  .and(GenericUpdateAppConnectionFieldsSchema(AppConnectionProvider.Okta));

export const OktaConnectionListItemSchema = z
  .object({
    name: z.literal("Okta"),
    app: z.literal(AppConnectionProvider.Okta),
    methods: z.nativeEnum(OktaConnectionMethod).array()
  })
  .describe(JSON.stringify({ title: APP_CONNECTION_NAME_MAP[AppConnectionProvider.Okta] }));
