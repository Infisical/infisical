import z from "zod";

import { AppConnections } from "../../app-connection-api-docs";
import { AppConnectionProvider } from "../../app-connection-enums";
import { BaseAppConnectionSchema } from "../../app-connection-schemas";
import { F5BigIpConnectionMethod } from "./f5-big-ip-connection-enums";

export const F5BigIpConnectionBasicAuthCredentialsSchema = z.object({
  hostname: z
    .string()
    .trim()
    .min(1, "Hostname is required")
    .max(512, "Hostname cannot exceed 512 characters")
    .refine(
      (val) =>
        !val.includes("/") && !val.includes("@") && !val.includes("?") && !val.includes(":") && !val.includes("#"),
      {
        message: "Hostname must not contain /, @, ?, :, or # characters"
      }
    ),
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

export const BaseF5BigIpConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.F5BigIp)
});

export const F5BigIpConnectionSchema = BaseF5BigIpConnectionSchema.extend({
  method: z.literal(F5BigIpConnectionMethod.BasicAuth),
  credentials: F5BigIpConnectionBasicAuthCredentialsSchema
});

export const ValidateF5BigIpConnectionCredentialsSchema = z.discriminatedUnion("method", [
  z.object({
    method: z
      .literal(F5BigIpConnectionMethod.BasicAuth)
      .describe(AppConnections.CREATE(AppConnectionProvider.F5BigIp).method),
    credentials: F5BigIpConnectionBasicAuthCredentialsSchema.describe(
      AppConnections.CREATE(AppConnectionProvider.F5BigIp).credentials
    )
  })
]);
