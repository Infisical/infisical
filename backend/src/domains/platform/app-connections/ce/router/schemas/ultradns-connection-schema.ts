import z from "zod";

import { AppConnections } from "../../models/app-connection-api-docs";
import { AppConnectionProvider } from "../../models/app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../models/app-connection-maps";
import { BaseAppConnectionSchema } from "../../models/app-connection-schemas";
import { UltraDNSConnectionMethod } from "../../models/providers/ultradns/ultradns-connection-enum";
import {
  UltraDNSConnectionUsernamePasswordCredentialsSchema,
  ValidateUltraDNSConnectionCredentialsSchema
} from "../../models/providers/ultradns/ultradns-connection-schema";
import {
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "./app-connection-schemas";

const BaseUltraDNSConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.UltraDNS)
});

export const SanitizedUltraDNSConnectionSchema = z.discriminatedUnion("method", [
  BaseUltraDNSConnectionSchema.extend({
    method: z.literal(UltraDNSConnectionMethod.UsernamePassword),
    credentials: UltraDNSConnectionUsernamePasswordCredentialsSchema.pick({ username: true, environment: true })
  }).describe(
    JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.UltraDNS]} (Username & Password)` })
  )
]);

export const CreateUltraDNSConnectionSchema = ValidateUltraDNSConnectionCredentialsSchema.and(
  GenericCreateAppConnectionFieldsSchema(AppConnectionProvider.UltraDNS)
);

export const UpdateUltraDNSConnectionSchema = z
  .object({
    credentials: UltraDNSConnectionUsernamePasswordCredentialsSchema.optional().describe(
      AppConnections.UPDATE(AppConnectionProvider.UltraDNS).credentials
    )
  })
  .and(GenericUpdateAppConnectionFieldsSchema(AppConnectionProvider.UltraDNS));

export const UltraDNSConnectionListItemSchema = z
  .object({
    name: z.literal("UltraDNS"),
    app: z.literal(AppConnectionProvider.UltraDNS),
    methods: z.nativeEnum(UltraDNSConnectionMethod).array()
  })
  .describe(JSON.stringify({ title: APP_CONNECTION_NAME_MAP[AppConnectionProvider.UltraDNS] }));
