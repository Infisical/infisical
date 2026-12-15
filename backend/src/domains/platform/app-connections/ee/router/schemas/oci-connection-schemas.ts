import z from "zod";

import { AppConnections } from "../../../ce/models/app-connection-api-docs";
import { AppConnectionProvider } from "../../../ce/models/app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../../ce/models/app-connection-maps";
import { BaseAppConnectionSchema } from "../../../ce/models/app-connection-schemas";
import {
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "../../../ce/router/schemas/app-connection-schemas";
import { OCIConnectionMethod } from "../../models/providers/oci/oci-connection-enums";
import {
  OCIConnectionAccessTokenCredentialsSchema,
  ValidateOCIConnectionCredentialsSchema
} from "../../models/providers/oci/oci-connection-schemas";

const BaseOCIConnectionSchema = BaseAppConnectionSchema.extend({ app: z.literal(AppConnectionProvider.OCI) });

export const SanitizedOCIConnectionSchema = z.discriminatedUnion("method", [
  BaseOCIConnectionSchema.extend({
    method: z.literal(OCIConnectionMethod.AccessKey),
    credentials: OCIConnectionAccessTokenCredentialsSchema.pick({
      userOcid: true,
      tenancyOcid: true,
      region: true,
      fingerprint: true
    })
  }).describe(JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.OCI]} (Access Key)` }))
]);

export const CreateOCIConnectionSchema = ValidateOCIConnectionCredentialsSchema.and(
  GenericCreateAppConnectionFieldsSchema(AppConnectionProvider.OCI)
);

export const UpdateOCIConnectionSchema = z
  .object({
    credentials: OCIConnectionAccessTokenCredentialsSchema.optional().describe(
      AppConnections.UPDATE(AppConnectionProvider.OCI).credentials
    )
  })
  .and(GenericUpdateAppConnectionFieldsSchema(AppConnectionProvider.OCI));

export const OCIConnectionListItemSchema = z
  .object({
    name: z.literal("OCI"),
    app: z.literal(AppConnectionProvider.OCI),
    methods: z.nativeEnum(OCIConnectionMethod).array()
  })
  .describe(JSON.stringify({ title: APP_CONNECTION_NAME_MAP[AppConnectionProvider.OCI] }));
