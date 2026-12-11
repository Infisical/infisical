import { z } from "zod";

import { CertificateAuthorities } from "@app/lib/api-docs/constants";

import { CaType } from "../certificate-authority-enums";
import {
  BaseCertificateAuthoritySchema,
  GenericCreateCertificateAuthorityFieldsSchema,
  GenericUpdateCertificateAuthorityFieldsSchema
} from "../certificate-authority-schemas";
import { GcpCasPoolTier } from "./gcp-cas-certificate-authority-enums";
import {
  GCP_CAS_POOL_NAME_FORMAT_MESSAGE,
  GCP_CAS_POOL_NAME_MAX_LENGTH,
  isValidGcpCasPoolName
} from "./gcp-cas-certificate-authority-validators";

export const GcpCasCertificateAuthorityInputConfigurationSchema = z.object({
  appConnectionId: z.string().uuid().trim().describe(CertificateAuthorities.CONFIGURATIONS.GCP_CAS.appConnectionId),
  caPoolName: z
    .string()
    .trim()
    .max(GCP_CAS_POOL_NAME_MAX_LENGTH, `CA pool name must be at most ${GCP_CAS_POOL_NAME_MAX_LENGTH} characters.`)
    .refine(isValidGcpCasPoolName, GCP_CAS_POOL_NAME_FORMAT_MESSAGE)
    .describe(CertificateAuthorities.CONFIGURATIONS.GCP_CAS.caPoolName)
});

export const GcpCasCertificateAuthorityConfigurationSchema = GcpCasCertificateAuthorityInputConfigurationSchema.extend({
  tier: z.nativeEnum(GcpCasPoolTier).describe(CertificateAuthorities.CONFIGURATIONS.GCP_CAS.tier)
});

export const GcpCasCertificateAuthoritySchema = BaseCertificateAuthoritySchema.extend({
  type: z.literal(CaType.GCP_CAS),
  configuration: GcpCasCertificateAuthorityConfigurationSchema
});

export const CreateGcpCasCertificateAuthoritySchema = GenericCreateCertificateAuthorityFieldsSchema(
  CaType.GCP_CAS
).extend({
  configuration: GcpCasCertificateAuthorityInputConfigurationSchema.describe(
    CertificateAuthorities.CONFIGURATION(CaType.GCP_CAS)
  )
});

export const UpdateGcpCasCertificateAuthoritySchema = GenericUpdateCertificateAuthorityFieldsSchema(
  CaType.GCP_CAS
).extend({
  configuration: GcpCasCertificateAuthorityInputConfigurationSchema.optional().describe(
    CertificateAuthorities.UPDATE_CONFIGURATION(CaType.GCP_CAS)
  )
});

export const GcpCasCertificateRequestMetadataSchema = z.object({
  gcpCas: z.object({
    sentToPool: z.string().optional(),
    claimedBy: z.string().optional(),
    certificateName: z.string().optional(),
    waitStartedAt: z.string().datetime()
  })
});
