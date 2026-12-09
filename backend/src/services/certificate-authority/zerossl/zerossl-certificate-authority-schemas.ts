import { z } from "zod";

import { CertificateAuthorities } from "@app/lib/api-docs/constants";

import { AcmeDnsProvider } from "../acme/acme-certificate-authority-enums";
import { CaType } from "../certificate-authority-enums";
import {
  BaseCertificateAuthoritySchema,
  GenericCreateCertificateAuthorityFieldsSchema,
  GenericUpdateCertificateAuthorityFieldsSchema
} from "../certificate-authority-schemas";
import { ExternalCaDnsZoneSchema, ExternalCaStoredDnsZoneSchema } from "../dns-providers/external-ca-dns-zones-schemas";
import {
  ZEROSSL_MAX_DNS_ZONES,
  ZEROSSL_VALIDITY_DAYS_200,
  ZEROSSL_VALIDITY_DAYS_90
} from "./zerossl-certificate-authority-enums";

const ZeroSslDnsZoneSchema = ExternalCaDnsZoneSchema.extend({
  appConnectionId: ExternalCaDnsZoneSchema.shape.appConnectionId.describe(
    CertificateAuthorities.CONFIGURATIONS.ZEROSSL.dnsZoneAppConnectionId
  )
});

const ZeroSslStoredDnsZoneSchema = ExternalCaStoredDnsZoneSchema.extend({
  appConnectionId: ZeroSslDnsZoneSchema.shape.appConnectionId
});

export const ZeroSslValidityDaysSchema = z.union([
  z.literal(ZEROSSL_VALIDITY_DAYS_90),
  z.literal(ZEROSSL_VALIDITY_DAYS_200)
]);

export const ZeroSslCertificateAuthorityConfigurationSchema = z.object({
  appConnectionId: z
    .string()
    .uuid()
    .trim()
    .describe("The ID of the ZeroSSL app connection to order certificates through."),
  dnsZones: ZeroSslDnsZoneSchema.array()
    .max(ZEROSSL_MAX_DNS_ZONES)
    .optional()
    .describe(CertificateAuthorities.CONFIGURATIONS.ZEROSSL.dnsZones)
});

export const ZeroSslCertificateAuthoritySchema = BaseCertificateAuthoritySchema.extend({
  type: z.literal(CaType.ZEROSSL),
  configuration: ZeroSslCertificateAuthorityConfigurationSchema.extend({
    dnsZones: ZeroSslStoredDnsZoneSchema.array()
      .optional()
      .describe(CertificateAuthorities.CONFIGURATIONS.ZEROSSL.dnsZones)
  })
});

export const CreateZeroSslCertificateAuthoritySchema = GenericCreateCertificateAuthorityFieldsSchema(
  CaType.ZEROSSL
).extend({
  configuration: ZeroSslCertificateAuthorityConfigurationSchema.describe(
    CertificateAuthorities.CONFIGURATION(CaType.ZEROSSL)
  )
});

export const UpdateZeroSslCertificateAuthoritySchema = GenericUpdateCertificateAuthorityFieldsSchema(
  CaType.ZEROSSL
).extend({
  configuration: ZeroSslCertificateAuthorityConfigurationSchema.optional().describe(
    CertificateAuthorities.UPDATE_CONFIGURATION(CaType.ZEROSSL)
  )
});

export const ZeroSslDcvRecordSchema = z.object({
  provider: z.nativeEnum(AcmeDnsProvider),
  appConnectionId: z.string().uuid(),
  hostedZoneId: z.string().min(1),
  zoneName: z.string().min(1),
  fqdn: z.string().min(1),
  target: z.string().min(1)
});

export const ZeroSslCertificateRequestMetadataSchema = z.object({
  zerossl: z.object({
    certificateId: z.string().trim().min(1),
    validityDays: ZeroSslValidityDaysSchema,
    orderPlacedAt: z.string(),
    lastCheckedAt: z.string().optional(),
    lastCheckStatus: z.string().optional(),
    isRenewal: z.boolean().optional(),
    originalCertificateId: z.string().uuid().optional(),
    dcvRecords: ZeroSslDcvRecordSchema.array().optional(),
    challengeTriggered: z.boolean().optional()
  })
});
