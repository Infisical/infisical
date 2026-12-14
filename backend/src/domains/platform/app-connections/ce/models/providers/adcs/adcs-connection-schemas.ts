import RE2 from "re2";
import { z } from "zod";

import { AppConnectionProvider } from "../../app-connection-enums";
import { APP_CONNECTION_NAME_MAP } from "../../app-connection-maps";
import {
  BaseAppConnectionSchema,
  GenericCreateAppConnectionFieldsSchema,
  GenericUpdateAppConnectionFieldsSchema
} from "../../app-connection-schemas";
import { ADCSConnectionMethod } from "./adcs-connection-enums";

export const ADCSUsernamePasswordCredentialsSchema = z.object({
  host: z
    .string()
    .trim()
    .min(1, "CA host required")
    .max(255)
    .describe("The AD CS server's DNS name (FQDN), for example ca01.corp.example.com."),
  username: z
    .string()
    .trim()
    .min(1, "Username required")
    .max(255)
    .describe("Windows login: DOMAIN\\user or user@domain."),
  password: z.string().trim().min(1, "Password required").max(255).describe("The account password.")
});

const KDC_ADDRESS_FORMAT_MESSAGE =
  "KDC Address must be a host name or IP address, optionally followed by a port from 1 to 65535";

const BRACKETED_KDC_ADDRESS = new RE2(/^\[[^\]]+\](?::(.*))?$/);
const PORT_DIGITS = new RE2(/^\d{1,5}$/);

// A bare IPv6 address has several colons and no port; anything else ending in ":<n>" is host:port.
const hasValidKdcPort = (value: string) => {
  const bracketed = BRACKETED_KDC_ADDRESS.exec(value);
  let port: string | undefined;
  if (bracketed) {
    [, port] = bracketed;
  } else if ((value.match(/:/g) ?? []).length === 1) {
    port = value.slice(value.indexOf(":") + 1);
  }
  if (port === undefined) return true;
  return PORT_DIGITS.test(port) && Number(port) >= 1 && Number(port) <= 65535;
};

export const ADCSKerberosCredentialsSchema = ADCSUsernamePasswordCredentialsSchema.extend({
  host: z
    .string()
    .trim()
    .min(1, "CA host required")
    .max(255)
    .describe("The CA server's FQDN, for example ca01.corp.example.com. For an IP address or alias, also set the SPN."),
  username: z
    .string()
    .trim()
    .min(1, "Username required")
    .max(255)
    .describe("The account's pre-Windows 2000 logon name, for example svc-pki."),
  realm: z
    .string()
    .trim()
    .min(1, "Realm required")
    .max(255)
    .regex(new RE2(/^[A-Za-z0-9._-]+$/), "Realm must be a DNS domain name, such as CORP.EXAMPLE.COM")
    .transform((v) => v.toUpperCase())
    .describe(
      "Your Active Directory domain's DNS name, for example CORP.EXAMPLE.COM. Not the short name like CORP. Stored in uppercase."
    ),
  kdcAddress: z
    .string()
    .trim()
    .max(255)
    .regex(new RE2(/^[A-Za-z0-9._:[\]-]*$/), KDC_ADDRESS_FORMAT_MESSAGE)
    .refine(hasValidKdcPort, KDC_ADDRESS_FORMAT_MESSAGE)
    .transform((v) => v || undefined)
    .optional()
    .describe(
      "A domain controller to sign in through, as a host name or IP address with an optional port (default 88). Leave blank to find one through DNS."
    ),
  spn: z
    .string()
    .trim()
    .max(500)
    .regex(
      new RE2(/^([A-Za-z0-9-]+\/[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*)?$/),
      "SPN must look like host/ca01.corp.example.com, without a realm"
    )
    .transform((v) => v || undefined)
    .optional()
    .describe(
      "The CA server's service principal name, for example host/ca01.corp.example.com. Leave blank to use host/<CA host>."
    )
});

const BaseADCSConnectionSchema = BaseAppConnectionSchema.extend({ app: z.literal(AppConnectionProvider.ADCS) });

export const ADCSConnectionSchema = z.intersection(
  BaseADCSConnectionSchema,
  z.discriminatedUnion("method", [
    z.object({
      method: z.literal(ADCSConnectionMethod.UsernamePassword),
      credentials: ADCSUsernamePasswordCredentialsSchema
    }),
    z.object({
      method: z.literal(ADCSConnectionMethod.Kerberos),
      credentials: ADCSKerberosCredentialsSchema
    })
  ])
);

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

export const ValidateADCSConnectionCredentialsSchema = z.discriminatedUnion("method", [
  z.object({
    method: z.literal(ADCSConnectionMethod.UsernamePassword),
    credentials: ADCSUsernamePasswordCredentialsSchema
  }),
  z.object({
    method: z.literal(ADCSConnectionMethod.Kerberos),
    credentials: ADCSKerberosCredentialsSchema
  })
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
