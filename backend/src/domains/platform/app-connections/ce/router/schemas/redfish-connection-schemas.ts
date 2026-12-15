import z from "zod";

import { AppConnections } from "../../models/app-connection-api-docs";
import { AppConnectionProvider } from "../../models/app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../models/app-connection-maps";
import { BaseAppConnectionSchema } from "../../models/app-connection-schemas";
import { RedfishConnectionMethod } from "../../models/providers/redfish/redfish-connection-enums";
import {
  RedfishConnectionBasicAuthCredentialsSchema,
  ValidateRedfishConnectionCredentialsSchema
} from "../../models/providers/redfish/redfish-connection-schemas";
import {
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "./app-connection-schemas";

const BaseRedfishConnectionSchema = BaseAppConnectionSchema.extend({ app: z.literal(AppConnectionProvider.Redfish) });

export const SanitizedRedfishConnectionSchema = z.discriminatedUnion("method", [
  BaseRedfishConnectionSchema.extend({
    method: z.literal(RedfishConnectionMethod.BasicAuth),
    credentials: RedfishConnectionBasicAuthCredentialsSchema.pick({
      hostname: true,
      port: true,
      username: true,
      sslRejectUnauthorized: true,
      sslCertificate: true
    })
  }).describe(JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.Redfish]} (Basic Auth)` }))
]);

export const CreateRedfishConnectionSchema = ValidateRedfishConnectionCredentialsSchema.and(
  GenericCreateAppConnectionFieldsSchema(AppConnectionProvider.Redfish, {
    supportsGateways: true
  })
);

export const UpdateRedfishConnectionSchema = z
  .object({
    credentials: RedfishConnectionBasicAuthCredentialsSchema.optional().describe(
      AppConnections.UPDATE(AppConnectionProvider.Redfish).credentials
    )
  })
  .and(
    GenericUpdateAppConnectionFieldsSchema(AppConnectionProvider.Redfish, {
      supportsGateways: true
    })
  );

export const RedfishConnectionListItemSchema = z
  .object({
    name: z.literal("Redfish"),
    app: z.literal(AppConnectionProvider.Redfish),
    methods: z.nativeEnum(RedfishConnectionMethod).array()
  })
  .describe(JSON.stringify({ title: APP_CONNECTION_NAME_MAP[AppConnectionProvider.Redfish] }));
