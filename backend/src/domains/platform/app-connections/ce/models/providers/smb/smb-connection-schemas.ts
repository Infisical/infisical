import { z } from "zod";

import {
  SMB_VALIDATION_LIMITS,
  validateDomain,
  validateHostname,
  validateSmbPassword,
  validateWindowsUsername
} from "@app/lib/validator/validate-smb";

import { AppConnections } from "../../app-connection-api-docs";
import { AppConnectionProvider } from "../../app-connection-enums";
import { BaseAppConnectionSchema } from "../../app-connection-schemas";
import { SmbConnectionMethod } from "./smb-connection-enums";

export const SmbConnectionCredentialsSchema = z.object({
  host: z
    .string()
    .trim()
    .min(1, "Host required")
    .max(SMB_VALIDATION_LIMITS.MAX_HOST_LENGTH, "Host too long")
    .refine((val) => validateHostname(val), {
      message: "Host can only contain alphanumeric characters, dots, and hyphens"
    })
    .refine((val) => !val.startsWith("-") && !val.startsWith("."), {
      message: "Host cannot start with a hyphen or period"
    })
    .describe(AppConnections.CREDENTIALS.SMB.host),
  port: z.coerce.number().int().min(1).max(65535).describe(AppConnections.CREDENTIALS.SMB.port),
  domain: z
    .string()
    .trim()
    .max(SMB_VALIDATION_LIMITS.MAX_DOMAIN_LENGTH, "Domain too long")
    .refine((val) => val === "" || validateDomain(val), {
      message: "Domain can only contain alphanumeric characters, dots, hyphens, and underscores"
    })
    .refine((val) => val === "" || (!val.startsWith("-") && !val.startsWith(".")), {
      message: "Domain cannot start with a hyphen or period"
    })
    .optional()
    .describe(AppConnections.CREDENTIALS.SMB.domain),
  username: z
    .string()
    .trim()
    .min(1, "Username required")
    .max(SMB_VALIDATION_LIMITS.MAX_ADMIN_USERNAME_LENGTH, "Username too long")
    .refine((val) => validateWindowsUsername(val), {
      message: "Username can only contain alphanumeric characters, underscores, hyphens, and periods"
    })
    .refine((val) => !val.startsWith("-") && !val.startsWith(".") && !val.endsWith("."), {
      message: "Username cannot start with a hyphen or period, and cannot end with a period"
    })
    .describe(AppConnections.CREDENTIALS.SMB.username),
  password: z
    .string()
    .min(1, "Password required")
    .refine((val) => validateSmbPassword(val), {
      message: "Password cannot contain: semicolons, spaces, quotes, or pipes"
    })
    .describe(AppConnections.CREDENTIALS.SMB.password)
});

// Validation schema for credentials
export const ValidateSmbConnectionCredentialsSchema = z.object({
  method: z.literal(SmbConnectionMethod.Credentials).describe(AppConnections.CREATE(AppConnectionProvider.SMB).method),
  credentials: SmbConnectionCredentialsSchema.describe(AppConnections.CREATE(AppConnectionProvider.SMB).credentials)
});

// Base connection schema
const BaseSmbConnectionSchema = BaseAppConnectionSchema.extend({
  app: z.literal(AppConnectionProvider.SMB)
});

// Full connection schema
export const SmbConnectionSchema = BaseSmbConnectionSchema.extend({
  method: z.literal(SmbConnectionMethod.Credentials),
  credentials: SmbConnectionCredentialsSchema
});
