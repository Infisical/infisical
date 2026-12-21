import { z } from "zod";

import {
  CertSubjectAlternativeNameType,
  CertSubjectAttributeType
} from "@app/helpers/certificateConstants";
import { CertificateRenewalKeySource } from "@app/hooks/api/certificates/enums";

export const renewalFormSchema = z
  .object({
    keySource: z.nativeEnum(CertificateRenewalKeySource),
    reissue: z.boolean().default(false),
    csr: z.string().trim().optional(),
    ttl: z.string().trim().min(1, "TTL is required"),
    subjectAttributes: z
      .array(
        z.object({
          type: z.nativeEnum(CertSubjectAttributeType),
          value: z.string().trim().min(1, "Value is required")
        })
      )
      .default([]),
    subjectAltNames: z
      .array(
        z.object({
          type: z.nativeEnum(CertSubjectAlternativeNameType),
          value: z.string().trim().min(1, "Value is required")
        })
      )
      .default([]),
    basicConstraints: z
      .object({
        isCA: z.boolean().default(false),
        pathLength: z.number().min(0).nullable().optional()
      })
      .default({ isCA: false }),
    signatureAlgorithm: z.string().optional(),
    keyAlgorithm: z.string().optional(),
    keyUsages: z.record(z.boolean().optional()).default({}),
    extendedKeyUsages: z.record(z.boolean().optional()).default({}),
    customExtensions: z
      .array(
        z.object({ oid: z.string().trim(), value: z.string(), critical: z.boolean().optional() })
      )
      .default([]),
    renewsFromStoredCsr: z.boolean().default(false)
  })
  .superRefine((data, ctx) => {
    if (data.keySource === CertificateRenewalKeySource.Csr && !data.csr) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["csr"],
        message: "A certificate signing request is required"
      });
    }
    if (data.keySource !== CertificateRenewalKeySource.Csr && !data.renewsFromStoredCsr) {
      if (!data.signatureAlgorithm) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["signatureAlgorithm"],
          message: "Signature algorithm is required"
        });
      }
      if (data.keySource === CertificateRenewalKeySource.New && !data.keyAlgorithm) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["keyAlgorithm"],
          message: "Key algorithm is required"
        });
      }
    }
  });

export type RenewalFormData = z.infer<typeof renewalFormSchema>;
