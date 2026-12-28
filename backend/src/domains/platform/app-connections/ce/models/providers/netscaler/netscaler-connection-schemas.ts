import z from "zod";

import { AppConnections } from "../../app-connection-api-docs";
import { AppConnectionProvider } from "../../app-connection-enums";
import { BaseAppConnectionSchema } from "../../app-connection-schemas";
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

export const BaseNetScalerConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.NetScaler)
});

export const NetScalerConnectionSchema = BaseNetScalerConnectionSchema.extend({
  method: z.literal(NetScalerConnectionMethod.BasicAuth),
  credentials: NetScalerConnectionBasicAuthCredentialsSchema
});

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
