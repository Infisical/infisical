import { z } from "zod";

import { CertificateAuthorities } from "@app/lib/api-docs/constants";

import { AcmeDnsProvider } from "../acme/acme-certificate-authority-enums";

export const ExternalCaDnsZoneSchema = z.object({
  provider: z.nativeEnum(AcmeDnsProvider).describe(CertificateAuthorities.CONFIGURATIONS.DNS_ZONES.provider),
  appConnectionId: z.string().uuid().trim().describe(CertificateAuthorities.CONFIGURATIONS.DNS_ZONES.appConnectionId),
  hostedZoneId: z
    .string()
    .trim()
    .min(1)
    .max(1024)
    .describe(CertificateAuthorities.CONFIGURATIONS.DNS_ZONES.hostedZoneId)
});

export const ExternalCaStoredDnsZoneSchema = ExternalCaDnsZoneSchema.extend({
  zoneName: z.string().describe(CertificateAuthorities.CONFIGURATIONS.DNS_ZONES.zoneName)
});
