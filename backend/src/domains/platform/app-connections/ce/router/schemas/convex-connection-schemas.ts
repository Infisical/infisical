import z from "zod";

import { AppConnections } from "../../models/app-connection-api-docs";
import { AppConnectionProvider } from "../../models/app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../models/app-connection-maps";
import { BaseAppConnectionSchema } from "../../models/app-connection-schemas";
import { ConvexConnectionMethod } from "../../models/providers/convex/convex-connection-enums";
import {
  ConvexConnectionAccessTokenCredentialsSchema,
  ValidateConvexConnectionCredentialsSchema
} from "../../models/providers/convex/convex-connection-schemas";
import {
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "./app-connection-schemas";

const BaseConvexConnectionSchema = BaseAppConnectionSchema.extend({ app: z.literal(AppConnectionProvider.Convex) });

export const SanitizedConvexConnectionSchema = z.discriminatedUnion("method", [
  BaseConvexConnectionSchema.extend({
    method: z.literal(ConvexConnectionMethod.PersonalAccessToken),
    credentials: ConvexConnectionAccessTokenCredentialsSchema.pick({
      instanceUrl: true
    })
  }).describe(
    JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.Convex]} (Personal Access Token)` })
  )
]);

export const CreateConvexConnectionSchema = ValidateConvexConnectionCredentialsSchema.and(
  GenericCreateAppConnectionFieldsSchema(AppConnectionProvider.Convex)
);

export const UpdateConvexConnectionSchema = z
  .object({
    credentials: ConvexConnectionAccessTokenCredentialsSchema.optional().describe(
      AppConnections.UPDATE(AppConnectionProvider.Convex).credentials
    )
  })
  .and(GenericUpdateAppConnectionFieldsSchema(AppConnectionProvider.Convex));

export const ConvexConnectionListItemSchema = z
  .object({
    name: z.literal("Convex"),
    app: z.literal(AppConnectionProvider.Convex),
    methods: z.nativeEnum(ConvexConnectionMethod).array()
  })
  .describe(JSON.stringify({ title: APP_CONNECTION_NAME_MAP[AppConnectionProvider.Convex] }));
