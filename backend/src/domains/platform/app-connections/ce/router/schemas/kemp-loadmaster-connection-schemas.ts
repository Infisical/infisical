import z from "zod";

import { AppConnections } from "../../models/app-connection-api-docs";
import { AppConnectionProvider } from "../../models/app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../models/app-connection-maps";
import { BaseAppConnectionSchema } from "../../models/app-connection-schemas";
import { KempLoadMasterConnectionMethod } from "../../models/providers/kemp-loadmaster/kemp-loadmaster-connection-enums";
import {
  KempLoadMasterConnectionBasicAuthCredentialsSchema,
  ValidateKempLoadMasterConnectionCredentialsSchema
} from "../../models/providers/kemp-loadmaster/kemp-loadmaster-connection-schemas";
import {
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "./app-connection-schemas";

const BaseKempLoadMasterConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.KempLoadMaster)
});

export const SanitizedKempLoadMasterConnectionSchema = z.discriminatedUnion("method", [
  BaseKempLoadMasterConnectionSchema.extend({
    method: z.literal(KempLoadMasterConnectionMethod.BasicAuth),
    credentials: KempLoadMasterConnectionBasicAuthCredentialsSchema.pick({
      hostname: true,
      port: true,
      username: true,
      sslRejectUnauthorized: true,
      sslCertificate: true
    })
  }).describe(
    JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.KempLoadMaster]} (Basic Auth)` })
  )
]);

export const CreateKempLoadMasterConnectionSchema = ValidateKempLoadMasterConnectionCredentialsSchema.and(
  GenericCreateAppConnectionFieldsSchema(AppConnectionProvider.KempLoadMaster, {
    supportsGateways: true
  })
);

export const UpdateKempLoadMasterConnectionSchema = z
  .object({
    credentials: KempLoadMasterConnectionBasicAuthCredentialsSchema.optional().describe(
      AppConnections.UPDATE(AppConnectionProvider.KempLoadMaster).credentials
    )
  })
  .and(
    GenericUpdateAppConnectionFieldsSchema(AppConnectionProvider.KempLoadMaster, {
      supportsGateways: true
    })
  );

export const KempLoadMasterConnectionListItemSchema = z
  .object({
    name: z.literal("Kemp LoadMaster"),
    app: z.literal(AppConnectionProvider.KempLoadMaster),
    methods: z.nativeEnum(KempLoadMasterConnectionMethod).array()
  })
  .describe(JSON.stringify({ title: APP_CONNECTION_NAME_MAP[AppConnectionProvider.KempLoadMaster] }));
