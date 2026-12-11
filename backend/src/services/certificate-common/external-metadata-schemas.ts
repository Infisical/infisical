import { z } from "zod";

import { AWSRegion } from "@app/services/app-connection/app-connection-enums";
import { AwsAcmValidationMethod } from "@app/services/certificate-authority/aws-acm-public-ca/aws-acm-public-ca-certificate-authority-enums";
import { CaType } from "@app/services/certificate-authority/certificate-authority-enums";
import { DIGICERT_MAX_CERTIFICATE_VALIDITY_DAYS } from "@app/services/certificate-authority/digicert/digicert-certificate-authority-enums";
import { ZeroSslValidityDaysSchema } from "@app/services/certificate-authority/zerossl/zerossl-certificate-authority-schemas";

export const AwsAcmPublicCaExternalMetadataSchema = z.object({
  type: z.literal(CaType.AWS_ACM_PUBLIC_CA),
  arn: z.string(),
  region: z.nativeEnum(AWSRegion),
  validationMethod: z.nativeEnum(AwsAcmValidationMethod)
});

export type TAwsAcmPublicCaExternalMetadata = z.infer<typeof AwsAcmPublicCaExternalMetadataSchema>;

export const DigiCertExternalMetadataSchema = z.object({
  type: z.literal(CaType.DIGICERT),
  orderId: z.number().int().positive().safe(),
  certificateId: z.number().int().positive().safe().optional()
});

const DigiCertImportExternalMetadataSchema = DigiCertExternalMetadataSchema.omit({ certificateId: true });

export type TDigiCertExternalMetadata = z.infer<typeof DigiCertExternalMetadataSchema>;

export const GoDaddyExternalMetadataSchema = z.object({
  type: z.literal(CaType.GODADDY),
  certificateId: z.string().trim().min(1)
});

export type TGoDaddyExternalMetadata = z.infer<typeof GoDaddyExternalMetadataSchema>;

export const GcpCasExternalMetadataSchema = z.object({
  type: z.literal(CaType.GCP_CAS),
  certificateName: z.string().trim().min(1)
});

export type TGcpCasExternalMetadata = z.infer<typeof GcpCasExternalMetadataSchema>;

export const ZeroSslExternalMetadataSchema = z.object({
  type: z.literal(CaType.ZEROSSL),
  certificateId: z.string().trim().min(1),
  validityDays: ZeroSslValidityDaysSchema
});

export type TZeroSslExternalMetadata = z.infer<typeof ZeroSslExternalMetadataSchema>;

export const ExternalMetadataSchema = z.discriminatedUnion("type", [
  AwsAcmPublicCaExternalMetadataSchema,
  DigiCertExternalMetadataSchema,
  GoDaddyExternalMetadataSchema,
  GcpCasExternalMetadataSchema,
  ZeroSslExternalMetadataSchema
]);

export type TExternalMetadata = z.infer<typeof ExternalMetadataSchema>;

export const ImportExternalMetadataSchema = z.discriminatedUnion("type", [DigiCertImportExternalMetadataSchema]);

export type TImportExternalMetadata = z.infer<typeof ImportExternalMetadataSchema>;

type TCertificateImportVerifierDeps = {
  digicertFns: {
    assertOrderMatchesCertificate: (args: {
      caId: string;
      orderId: number;
      certificatePem: string;
    }) => Promise<Pick<TDigiCertExternalMetadata, "certificateId">>;
  };
};

type TCertificateImportLinkage = {
  externalMetadataSchema: z.ZodTypeAny | null;
  referenceLabel?: string;
  verifyCertificate?: (
    args: { caId: string; externalMetadata: TImportExternalMetadata; certificatePem: string },
    deps: TCertificateImportVerifierDeps
  ) => Promise<Pick<TDigiCertExternalMetadata, "certificateId">>;
};

export const CertificateImportLinkageMap: Partial<Record<CaType, TCertificateImportLinkage>> = {
  [CaType.INTERNAL]: { externalMetadataSchema: null },
  [CaType.DIGICERT]: {
    externalMetadataSchema: DigiCertImportExternalMetadataSchema,
    referenceLabel: "DigiCert order ID",
    verifyCertificate: ({ caId, externalMetadata, certificatePem }, { digicertFns }) =>
      digicertFns.assertOrderMatchesCertificate({ caId, orderId: externalMetadata.orderId, certificatePem })
  }
};

export const CertificateReissueMap: Partial<Record<CaType, { orderSchema: z.ZodTypeAny; maxValidityDays: number }>> = {
  [CaType.DIGICERT]: {
    orderSchema: DigiCertExternalMetadataSchema,
    maxValidityDays: DIGICERT_MAX_CERTIFICATE_VALIDITY_DAYS
  }
};

export const CertificateRenewalTtlMap: Partial<Record<CaType, (externalMetadata: unknown) => string | undefined>> = {
  [CaType.ZEROSSL]: (externalMetadata) => {
    const parsed = ZeroSslExternalMetadataSchema.safeParse(externalMetadata);
    return parsed.success ? `${parsed.data.validityDays}d` : undefined;
  }
};

export const getExternalMetadataRenewalTtl = (externalMetadata: unknown): string | undefined => {
  if (!externalMetadata || typeof externalMetadata !== "object" || !("type" in externalMetadata)) {
    return undefined;
  }
  const { type } = externalMetadata as { type?: unknown };
  if (typeof type !== "string") return undefined;
  const resolver = CertificateRenewalTtlMap[type as CaType];
  return resolver ? resolver(externalMetadata) : undefined;
};

export const CA_TYPE_LABEL: Record<CaType, string> = {
  [CaType.INTERNAL]: "Internal CA",
  [CaType.ACME]: "ACME",
  [CaType.ADCS]: "Microsoft ADCS",
  [CaType.AZURE_AD_CS]: "Azure ADCS",
  [CaType.AWS_PCA]: "AWS Private CA",
  [CaType.AWS_ACM_PUBLIC_CA]: "AWS ACM Public CA",
  [CaType.DIGICERT]: "DigiCert CertCentral",
  [CaType.VENAFI_TPP]: "Venafi TPP",
  [CaType.GODADDY]: "GoDaddy",
  [CaType.GCP_CAS]: "Google Cloud CA Service",
  [CaType.ZEROSSL]: "ZeroSSL"
};
