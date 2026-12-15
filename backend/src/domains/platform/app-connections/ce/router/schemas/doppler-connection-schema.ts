import z from "zod";

import { AppConnections } from "../../models/app-connection-api-docs";
import { AppConnectionProvider } from "../../models/app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../models/app-connection-maps";
import { BaseAppConnectionSchema } from "../../models/app-connection-schemas";
import { DopplerConnectionMethod } from "../../models/providers/doppler/doppler-connection-enums";
import {
  DopplerConnectionApiTokenCredentialsSchema,
  ValidateDopplerConnectionCredentialsSchema
} from "../../models/providers/doppler/doppler-connection-schema";
import {
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "./app-connection-schemas";

const BaseDopplerConnectionSchema = BaseAppConnectionSchema.extend({ app: z.literal(AppConnectionProvider.Doppler) });

export const SanitizedDopplerConnectionSchema = z.discriminatedUnion("method", [
  BaseDopplerConnectionSchema.extend({
    method: z.literal(DopplerConnectionMethod.ApiToken),
    credentials: DopplerConnectionApiTokenCredentialsSchema.pick({})
  }).describe(JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.Doppler]} (API Token)` }))
]);

export const CreateDopplerConnectionSchema = ValidateDopplerConnectionCredentialsSchema.and(
  GenericCreateAppConnectionFieldsSchema(AppConnectionProvider.Doppler)
);

export const UpdateDopplerConnectionSchema = z
  .object({
    credentials: DopplerConnectionApiTokenCredentialsSchema.optional().describe(
      AppConnections.UPDATE(AppConnectionProvider.Doppler).credentials
    )
  })
  .and(GenericUpdateAppConnectionFieldsSchema(AppConnectionProvider.Doppler));

export const DopplerConnectionListItemSchema = z
  .object({
    name: z.literal("Doppler"),
    app: z.literal(AppConnectionProvider.Doppler),
    methods: z.nativeEnum(DopplerConnectionMethod).array()
  })
  .describe(JSON.stringify({ title: APP_CONNECTION_NAME_MAP[AppConnectionProvider.Doppler] }));
