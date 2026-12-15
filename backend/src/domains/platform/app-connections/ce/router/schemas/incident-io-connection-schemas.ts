import z from "zod";

import { AppConnections } from "../../models/app-connection-api-docs";
import { AppConnectionProvider } from "../../models/app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../models/app-connection-maps";
import { BaseAppConnectionSchema } from "../../models/app-connection-schemas";
import { IncidentIoConnectionMethod } from "../../models/providers/incident-io/incident-io-connection-enums";
import {
  IncidentIoConnectionApiKeyCredentialsSchema,
  ValidateIncidentIoConnectionCredentialsSchema
} from "../../models/providers/incident-io/incident-io-connection-schemas";
import {
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "./app-connection-schemas";

const BaseIncidentIoConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.IncidentIo)
});

export const SanitizedIncidentIoConnectionSchema = z.discriminatedUnion("method", [
  BaseIncidentIoConnectionSchema.extend({
    method: z.literal(IncidentIoConnectionMethod.ApiKey),
    credentials: IncidentIoConnectionApiKeyCredentialsSchema.pick({})
  }).describe(JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.IncidentIo]} (API Key)` }))
]);

export const CreateIncidentIoConnectionSchema = ValidateIncidentIoConnectionCredentialsSchema.and(
  GenericCreateAppConnectionFieldsSchema(AppConnectionProvider.IncidentIo)
);

export const UpdateIncidentIoConnectionSchema = z
  .object({
    credentials: IncidentIoConnectionApiKeyCredentialsSchema.optional().describe(
      AppConnections.UPDATE(AppConnectionProvider.IncidentIo).credentials
    )
  })
  .and(GenericUpdateAppConnectionFieldsSchema(AppConnectionProvider.IncidentIo));

export const IncidentIoConnectionListItemSchema = z
  .object({
    name: z.literal("incident.io"),
    app: z.literal(AppConnectionProvider.IncidentIo),
    methods: z.nativeEnum(IncidentIoConnectionMethod).array()
  })
  .describe(JSON.stringify({ title: APP_CONNECTION_NAME_MAP[AppConnectionProvider.IncidentIo] }));
