import z from "zod";

import { AppConnections } from "../../app-connection-api-docs";
import { AppConnectionProvider } from "../../app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../app-connection-maps";
import {
  BaseAppConnectionSchema,
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "../../app-connection-schemas";
import { NetScalerConnectionMethod } from "./netscaler-connection-enums";

export const NetScalerConnectionBasicAuthCredentialsSchema = z.object({
  hostname: z
    .string()
    .trim()
    .min(1, "Hostname is required")
    .max(512, "Hostname cannot exceed 512 characters")
    .refine((val) => !val.includes("/") && !val.includes("@") && !val.includes("?"), {
      message: "Hostname must not contain /, @, or ? characters"
    }),
  port: z.number().int().min(1).max(65535).optional(),
  username: z.string().trim().min(1, "Username is required").max(256, "Username cannot exceed 256 characters"),
  password: z.string().trim().min(1, "Password is required").max(512, "Password cannot exceed 512 characters"),
  sslRejectUnauthorized: z.boolean().optional(),
  sslCertificate: z
    .string()
    .trim()
    .transform((value) => value || undefined)
    .optional()
});

const BaseNetScalerConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.NetScaler)
});

export const NetScalerConnectionSchema = BaseNetScalerConnectionSchema.extend({
  method: z.literal(NetScalerConnectionMethod.BasicAuth),
  credentials: NetScalerConnectionBasicAuthCredentialsSchema
});

export const SanitizedNetScalerConnectionSchema = z.discriminatedUnion("method", [
  BaseNetScalerConnectionSchema.extend({
    method: z.literal(NetScalerConnectionMethod.BasicAuth),
    credentials: NetScalerConnectionBasicAuthCredentialsSchema.pick({
      hostname: true,
      port: true,
      username: true,
      sslRejectUnauthorized: true,
      sslCertificate: true
    })
  }).describe(JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.NetScaler]} (Basic Auth)` }))
]);

export const ValidateNetScalerConnectionCredentialsSchema = z.discriminatedUnion("method", [
  z.object({
    method: z
      .literal(NetScalerConnectionMethod.BasicAuth)
      .describe(AppConnections.CREATE(AppConnectionProvider.NetScaler).method),
    credentials: NetScalerConnectionBasicAuthCredentialsSchema.describe(
      AppConnections.CREATE(AppConnectionProvider.NetScaler).credentials
    )
  })
]);

export const CreateNetScalerConnectionSchema = ValidateNetScalerConnectionCredentialsSchema.and(
  GenericCreateAppConnectionFieldsSchema(AppConnectionProvider.NetScaler, {
    supportsGateways: true
  })
);

export const UpdateNetScalerConnectionSchema = z
  .object({
    credentials: NetScalerConnectionBasicAuthCredentialsSchema.optional().describe(
      AppConnections.UPDATE(AppConnectionProvider.NetScaler).credentials
    )
  })
  .and(
    GenericUpdateAppConnectionFieldsSchema(AppConnectionProvider.NetScaler, {
      supportsGateways: true
    })
  );

export const NetScalerConnectionListItemSchema = z
  .object({
    name: z.literal("NetScaler"),
    app: z.literal(AppConnectionProvider.NetScaler),
    methods: z.nativeEnum(NetScalerConnectionMethod).array()
  })
  .describe(JSON.stringify({ title: APP_CONNECTION_NAME_MAP[AppConnectionProvider.NetScaler] }));
