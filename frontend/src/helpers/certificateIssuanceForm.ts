import { z } from "zod";

import {
  CertSubjectAlternativeNameType,
  CertSubjectAttributeType
} from "@app/helpers/certificateConstants";
import { buildExtendedKeyUsageToggleSchema } from "@app/hooks/api/certificates/constants";
import { CertKeyUsage } from "@app/hooks/api/certificates/enums";

export enum RequestMethod {
  MANAGED = "managed",
  CSR = "csr"
}

const subjectAttributesField = z
  .array(
    z.object({
      type: z.nativeEnum(CertSubjectAttributeType),
      value: z.string().min(1, "Value is required")
    })
  )
  .optional();

const subjectAltNamesField = z
  .array(
    z.object({
      type: z.nativeEnum(CertSubjectAlternativeNameType),
      value: z.string().min(1, "Value is required"),
      isFromCommonName: z.boolean().optional()
    })
  )
  .default([]);

const basicConstraintsField = z
  .object({
    isCA: z.boolean().default(false),
    pathLength: z.number().min(0).nullable().optional()
  })
  .optional();

const keyUsagesField = z
  .object({
    [CertKeyUsage.DIGITAL_SIGNATURE]: z.boolean().optional(),
    [CertKeyUsage.KEY_ENCIPHERMENT]: z.boolean().optional(),
    [CertKeyUsage.NON_REPUDIATION]: z.boolean().optional(),
    [CertKeyUsage.DATA_ENCIPHERMENT]: z.boolean().optional(),
    [CertKeyUsage.KEY_AGREEMENT]: z.boolean().optional(),
    [CertKeyUsage.KEY_CERT_SIGN]: z.boolean().optional(),
    [CertKeyUsage.CRL_SIGN]: z.boolean().optional(),
    [CertKeyUsage.ENCIPHER_ONLY]: z.boolean().optional(),
    [CertKeyUsage.DECIPHER_ONLY]: z.boolean().optional()
  })
  .default({});

const extendedKeyUsagesField = z
  .object({
    ...buildExtendedKeyUsageToggleSchema(z.boolean().optional())
  })
  .default({});

type CaFormVariant = "default" | "adcs" | "awsPca";

// Mirrored in backend aws-pca-certificate-authority-enums.ts; update both.
export const AWS_PCA_MAX_CA_PATH_LENGTH = 3;

const buildFormSchema = (variant: CaFormVariant) => {
  const isAdcs = variant === "adcs";
  const baseSchema = z.object({
    profileId: z.string().min(1, "Profile is required"),
    ttl: isAdcs ? z.string().trim().optional() : z.string().trim().min(1, "TTL is required"),
    metadata: z
      .array(
        z.object({
          key: z.string().trim().min(1, "Key is required"),
          value: z.string().trim().default("")
        })
      )
      .optional()
  });

  const csrSchema = baseSchema.extend({
    requestMethod: z.literal(RequestMethod.CSR),
    csr: z.string().min(1, "CSR is required")
  });

  const managedSchema = baseSchema.extend({
    requestMethod: z.literal(RequestMethod.MANAGED),
    subjectAttributes: subjectAttributesField,
    subjectAltNames: subjectAltNamesField,
    basicConstraints: basicConstraintsField,
    signatureAlgorithm: isAdcs
      ? z.string().optional()
      : z.string().min(1, "Signature algorithm is required"),
    keyAlgorithm: z.string().min(1, "Key algorithm is required"),
    keyUsages: keyUsagesField,
    extendedKeyUsages: extendedKeyUsagesField,
    customExtensions: z
      .array(z.object({ oid: z.string(), value: z.string(), critical: z.boolean().optional() }))
      .optional()
  });

  return z
    .discriminatedUnion("requestMethod", [csrSchema, managedSchema])
    .superRefine((data, ctx) => {
      if (variant !== "awsPca" || data.requestMethod !== RequestMethod.MANAGED) return;
      if (!data.basicConstraints?.isCA) return;

      const { pathLength } = data.basicConstraints;
      if (pathLength === undefined || pathLength === null) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["basicConstraints", "pathLength"],
          message: `AWS Private CA requires a path length between 0 and ${AWS_PCA_MAX_CA_PATH_LENGTH} for CA certificates`
        });
        return;
      }
      if (pathLength > AWS_PCA_MAX_CA_PATH_LENGTH) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["basicConstraints", "pathLength"],
          message: `AWS Private CA supports a maximum path length of ${AWS_PCA_MAX_CA_PATH_LENGTH}`
        });
      }
    });
};

export const strictFormSchema = buildFormSchema("default");
export const adcsFormSchema = buildFormSchema("adcs");
export const awsPcaFormSchema = buildFormSchema("awsPca");

export type FormData = z.infer<typeof adcsFormSchema>;
