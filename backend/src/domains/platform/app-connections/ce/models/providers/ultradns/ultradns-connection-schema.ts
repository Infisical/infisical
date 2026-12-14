import z from "zod";

import { AppConnections } from "../../app-connection-api-docs";
import { AppConnectionProvider } from "../../app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../app-connection-maps";
import {
  BaseAppConnectionSchema,
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "../../app-connection-schemas";
import { UltraDNSConnectionMethod, UltraDNSEnvironment } from "./ultradns-connection-enum";

export const UltraDNSConnectionUsernamePasswordCredentialsSchema = z.object({
  username: z
    .string()
    .trim()
    .min(1, "Username required")
    .max(256, "Username cannot exceed 256 characters")
    .describe("The username of the UltraDNS user. The user can't have Two Factor Mobile Authentication enabled."),
  password: z
    .string()
    .trim()
    .min(1, "Password required")
    .max(256, "Password cannot exceed 256 characters")
    .describe("The password of the UltraDNS user."),
  environment: z
    .nativeEnum(UltraDNSEnvironment)
    .describe(
      "The UltraDNS API to connect to: production (api.ultradns.com) or test (the UltraDNS customer test environment at test-api.ultradns.com)."
    )
});

const BaseUltraDNSConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.UltraDNS)
});

export const UltraDNSConnectionSchema = BaseUltraDNSConnectionSchema.extend({
  method: z.literal(UltraDNSConnectionMethod.UsernamePassword),
  credentials: UltraDNSConnectionUsernamePasswordCredentialsSchema
});

export const SanitizedUltraDNSConnectionSchema = z.discriminatedUnion("method", [
  BaseUltraDNSConnectionSchema.extend({
    method: z.literal(UltraDNSConnectionMethod.UsernamePassword),
    credentials: UltraDNSConnectionUsernamePasswordCredentialsSchema.pick({ username: true, environment: true })
  }).describe(
    JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.UltraDNS]} (Username & Password)` })
  )
]);

export const ValidateUltraDNSConnectionCredentialsSchema = z.discriminatedUnion("method", [
  z.object({
    method: z
      .literal(UltraDNSConnectionMethod.UsernamePassword)
      .describe(AppConnections.CREATE(AppConnectionProvider.UltraDNS).method),
    credentials: UltraDNSConnectionUsernamePasswordCredentialsSchema.describe(
      AppConnections.CREATE(AppConnectionProvider.UltraDNS).credentials
    )
  })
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
