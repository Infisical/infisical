import { z } from "zod";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../models/app-connection-maps";
import { BaseAppConnectionSchema } from "../../models/app-connection-schemas";
import { WinRMConnectionMethod } from "../../models/providers/winrm/winrm-connection-enums";
import {
  WinRMUsernamePasswordCredentialsSchema,
  ValidateWinRMConnectionCredentialsSchema
} from "../../models/providers/winrm/winrm-connection-schemas";
import {
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "./app-connection-schemas";

const BaseWinRMConnectionSchema = BaseAppConnectionSchema.extend({ app: z.literal(AppConnectionProvider.WinRM) });

export const SanitizedWinRMConnectionSchema = z.discriminatedUnion("method", [
  BaseWinRMConnectionSchema.extend({
    method: z.literal(WinRMConnectionMethod.UsernamePassword),
    // Never return the password.
    credentials: WinRMUsernamePasswordCredentialsSchema.pick({
      host: true,
      port: true,
      username: true,
      sslEnabled: true,
      sslRejectUnauthorized: true,
      sslCertificate: true
    })
  }).describe(
    JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.WinRM]} (Username and Password)` })
  )
]);

export const CreateWinRMConnectionSchema = ValidateWinRMConnectionCredentialsSchema.and(
  GenericCreateAppConnectionFieldsSchema(AppConnectionProvider.WinRM, { supportsGateways: true })
);

export const UpdateWinRMConnectionSchema = z
  .object({
    credentials: WinRMUsernamePasswordCredentialsSchema.optional()
  })
  .and(GenericUpdateAppConnectionFieldsSchema(AppConnectionProvider.WinRM, { supportsGateways: true }));

export const WinRMConnectionListItemSchema = z
  .object({
    name: z.literal("Windows (WinRM)"),
    app: z.literal(AppConnectionProvider.WinRM),
    methods: z.nativeEnum(WinRMConnectionMethod).array()
  })
  .describe(JSON.stringify({ title: APP_CONNECTION_NAME_MAP[AppConnectionProvider.WinRM] }));
