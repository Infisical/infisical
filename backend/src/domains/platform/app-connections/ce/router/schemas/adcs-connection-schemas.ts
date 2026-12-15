import { z } from "zod";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../models/app-connection-maps";
import { BaseAppConnectionSchema } from "../../models/app-connection-schemas";
import { ADCSConnectionMethod } from "../../models/providers/adcs/adcs-connection-enums";
import {
  ADCSUsernamePasswordCredentialsSchema,
  ADCSKerberosCredentialsSchema,
  ValidateADCSConnectionCredentialsSchema
} from "../../models/providers/adcs/adcs-connection-schemas";
import {
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "./app-connection-schemas";

const BaseADCSConnectionSchema = BaseAppConnectionSchema.extend({ app: z.literal(AppConnectionProvider.ADCS) });

export const SanitizedADCSConnectionSchema = z.discriminatedUnion("method", [
  BaseADCSConnectionSchema.extend({
    method: z.literal(ADCSConnectionMethod.UsernamePassword),
    // Never return the password.
    credentials: ADCSUsernamePasswordCredentialsSchema.pick({ host: true, username: true })
  }).describe(JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.ADCS]} (NTLM)` })),
  BaseADCSConnectionSchema.extend({
    method: z.literal(ADCSConnectionMethod.Kerberos),
    credentials: ADCSKerberosCredentialsSchema.pick({
      host: true,
      username: true,
      realm: true,
      kdcAddress: true,
      spn: true
    })
  }).describe(JSON.stringify({ title: `${APP_CONNECTION_NAME_MAP[AppConnectionProvider.ADCS]} (Kerberos)` }))
]);

export const CreateADCSConnectionSchema = ValidateADCSConnectionCredentialsSchema.and(
  GenericCreateAppConnectionFieldsSchema(AppConnectionProvider.ADCS, { supportsGateways: true })
);

export const UpdateADCSConnectionSchema = z
  .object({
    // One schema for both methods: a union falls back to NTLM when a Kerberos field is invalid, which strips realm,
    // KDC and SPN and hides that field's message. The stored method's schema trims an NTLM body afterwards.
    credentials: ADCSKerberosCredentialsSchema.extend({
      host: ADCSUsernamePasswordCredentialsSchema.shape.host,
      username: ADCSUsernamePasswordCredentialsSchema.shape.username.describe(
        "For NTLM, DOMAIN\\user or user@domain. For Kerberos, the pre-Windows 2000 logon name, for example svc-pki."
      ),
      realm: ADCSKerberosCredentialsSchema.shape.realm
        .optional()
        .describe("Kerberos only. Your Active Directory domain's DNS name, for example CORP.EXAMPLE.COM."),
      kdcAddress: ADCSKerberosCredentialsSchema.shape.kdcAddress.describe(
        "Kerberos only. A domain controller to sign in through, as a host name or IP address with an optional port (default 88)."
      ),
      spn: ADCSKerberosCredentialsSchema.shape.spn.describe(
        "Kerberos only. The CA server's service principal name, for example host/ca01.corp.example.com."
      )
    }).optional()
  })
  .and(GenericUpdateAppConnectionFieldsSchema(AppConnectionProvider.ADCS, { supportsGateways: true }));

export const ADCSConnectionListItemSchema = z
  .object({
    name: z.literal("ADCS"),
    app: z.literal(AppConnectionProvider.ADCS),
    methods: z.nativeEnum(ADCSConnectionMethod).array()
  })
  .describe(JSON.stringify({ title: APP_CONNECTION_NAME_MAP[AppConnectionProvider.ADCS] }));
