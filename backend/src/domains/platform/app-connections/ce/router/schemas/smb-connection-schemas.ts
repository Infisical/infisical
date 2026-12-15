import { z } from "zod";

import { AppConnections } from "../../models/app-connection-api-docs";
import { AppConnectionProvider } from "../../models/app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../models/app-connection-maps";
import { BaseAppConnectionSchema } from "../../models/app-connection-schemas";
import { SmbConnectionMethod } from "../../models/providers/smb/smb-connection-enums";
import {
  SmbConnectionCredentialsSchema,
  ValidateSmbConnectionCredentialsSchema
} from "../../models/providers/smb/smb-connection-schemas";
import {
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "./app-connection-schemas";

// Create connection schema
export const CreateSmbConnectionSchema = ValidateSmbConnectionCredentialsSchema.and(
  GenericCreateAppConnectionFieldsSchema(AppConnectionProvider.SMB, {
    supportsGateways: true
  })
);

// Update connection schema
export const UpdateSmbConnectionSchema = z
  .object({
    credentials: SmbConnectionCredentialsSchema.optional().describe(
      AppConnections.UPDATE(AppConnectionProvider.SMB).credentials
    )
  })
  .and(
    GenericUpdateAppConnectionFieldsSchema(AppConnectionProvider.SMB, {
      supportsGateways: true
    })
  );

// Base connection schema
const BaseSmbConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.SMB)
});

// Sanitized credentials schema (excludes sensitive fields)
const SanitizedSmbConnectionCredentialsSchema = z.object({
  host: z.string(),
  port: z.number(),
  domain: z.string().optional(),
  username: z.string()
});

// Sanitized schema (excludes sensitive fields)
export const SanitizedSmbConnectionSchema = z.discriminatedUnion("method", [
  BaseSmbConnectionSchema.extend({
    method: z.literal(SmbConnectionMethod.Credentials),
    credentials: SanitizedSmbConnectionCredentialsSchema
  }).describe(JSON.stringify({ title: APP_CONNECTION_NAME_MAP[AppConnectionProvider.SMB] }))
]);

// List item schema
export const SmbConnectionListItemSchema = z
  .object({
    name: z.literal("Windows (SMB)"),
    app: z.literal(AppConnectionProvider.SMB),
    methods: z.nativeEnum(SmbConnectionMethod).array()
  })
  .describe(JSON.stringify({ title: APP_CONNECTION_NAME_MAP[AppConnectionProvider.SMB] }));
