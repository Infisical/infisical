import z from "zod";

import { AppConnections } from "../../models/app-connection-api-docs";
import { AppConnectionProvider } from "../../models/app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../models/app-connection-maps";
import { BaseAppConnectionSchema } from "../../models/app-connection-schemas";
import { Cloud66ConnectionMethod } from "../../models/providers/cloud-66/cloud-66-connection-enums";
import {
  Cloud66ConnectionAccessTokenCredentialsSchema,
  ValidateCloud66ConnectionCredentialsSchema
} from "../../models/providers/cloud-66/cloud-66-connection-schemas";
import {
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "./app-connection-schemas";

const BaseCloud66ConnectionSchema = BaseAppConnectionSchema.extend({ app: z.literal(AppConnectionProvider.Cloud66) });

export const SanitizedCloud66ConnectionSchema = z.discriminatedUnion("method", [
  BaseCloud66ConnectionSchema.extend({
    method: z.literal(Cloud66ConnectionMethod.AccessToken),
    credentials: z.object({})
  }).describe(
    JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.Cloud66]} (Personal Access Token)` })
  )
]);

export const CreateCloud66ConnectionSchema = ValidateCloud66ConnectionCredentialsSchema.and(
  GenericCreateAppConnectionFieldsSchema(AppConnectionProvider.Cloud66)
);

export const UpdateCloud66ConnectionSchema = z
  .object({
    credentials: Cloud66ConnectionAccessTokenCredentialsSchema.optional().describe(
      AppConnections.UPDATE(AppConnectionProvider.Cloud66).credentials
    )
  })
  .and(GenericUpdateAppConnectionFieldsSchema(AppConnectionProvider.Cloud66));

export const Cloud66ConnectionListItemSchema = z
  .object({
    name: z.literal("Cloud 66"),
    app: z.literal(AppConnectionProvider.Cloud66),
    methods: z.nativeEnum(Cloud66ConnectionMethod).array()
  })
  .describe(JSON.stringify({ title: APP_CONNECTION_NAME_MAP[AppConnectionProvider.Cloud66] }));
