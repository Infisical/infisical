import z from "zod";

import { AppConnections } from "../../models/app-connection-api-docs";
import { AppConnectionProvider } from "../../models/app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../models/app-connection-maps";
import { BaseAppConnectionSchema } from "../../models/app-connection-schemas";
import { OVHConnectionMethod } from "../../models/providers/ovh/ovh-connection-enums";
import {
  OvhConnectionCertificateCredentialsSchema,
  OvhConnectionTokenCredentialsSchema,
  ValidateOvhConnectionCredentialsSchema
} from "../../models/providers/ovh/ovh-connection-schemas";
import {
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "./app-connection-schemas";

const BaseOvhConnectionSchema = BaseAppConnectionSchema.extend({ app: z.literal(AppConnectionProvider.OVH) });

export const SanitizedOvhConnectionSchema = z.discriminatedUnion("method", [
  BaseOvhConnectionSchema.extend({
    method: z.literal(OVHConnectionMethod.Certificate),
    credentials: OvhConnectionCertificateCredentialsSchema.pick({
      okmsDomain: true,
      okmsId: true
    })
  }).describe(JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.OVH]} (Certificate)` })),
  BaseOvhConnectionSchema.extend({
    method: z.literal(OVHConnectionMethod.Token),
    credentials: OvhConnectionTokenCredentialsSchema.pick({
      okmsDomain: true,
      okmsId: true
    })
  }).describe(JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.OVH]} (Token)` }))
]);

export const CreateOvhConnectionSchema = ValidateOvhConnectionCredentialsSchema.and(
  GenericCreateAppConnectionFieldsSchema(AppConnectionProvider.OVH)
);

export const UpdateOvhConnectionSchema = z
  .object({
    credentials: z
      .union([OvhConnectionCertificateCredentialsSchema, OvhConnectionTokenCredentialsSchema])
      .optional()
      .describe(AppConnections.UPDATE(AppConnectionProvider.OVH).credentials)
  })
  .and(GenericUpdateAppConnectionFieldsSchema(AppConnectionProvider.OVH));

export const OvhConnectionListItemSchema = z
  .object({
    name: z.literal("OVHcloud"),
    app: z.literal(AppConnectionProvider.OVH),
    methods: z.nativeEnum(OVHConnectionMethod).array()
  })
  .describe(JSON.stringify({ title: APP_CONNECTION_NAME_MAP[AppConnectionProvider.OVH] }));
