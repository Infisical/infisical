import { z } from "zod";

import { EventType } from "@app/ee/services/audit-log/audit-log-types";
import { ApiDocsTags } from "@app/lib/api-docs";
import { AuthMode } from "@app/lib/auth/actor-types";
import { readLimit } from "@app/server/config/rateLimiter";
import { openApiHidden } from "@app/server/lib/schemas";
import { verifyAuth } from "@app/server/plugins/auth/verify-auth";
import { SanitizedAcmeCertificateAuthoritySchema } from "@app/services/certificate-authority/acme/acme-certificate-authority-schemas";
import { ADCSCertificateAuthoritySchema } from "@app/services/certificate-authority/adcs/adcs-certificate-authority-schemas";
import { AwsAcmPublicCaCertificateAuthoritySchema } from "@app/services/certificate-authority/aws-acm-public-ca/aws-acm-public-ca-certificate-authority-schemas";
import { AwsPcaCertificateAuthoritySchema } from "@app/services/certificate-authority/aws-pca/aws-pca-certificate-authority-schemas";
import { AzureAdCsCertificateAuthoritySchema } from "@app/services/certificate-authority/azure-ad-cs/azure-ad-cs-certificate-authority-schemas";
import { CaType } from "@app/services/certificate-authority/certificate-authority-enums";
import { DigiCertCertificateAuthoritySchema } from "@app/services/certificate-authority/digicert/digicert-certificate-authority-schemas";
import { GoDaddyCertificateAuthoritySchema } from "@app/services/certificate-authority/godaddy/godaddy-certificate-authority-schemas";
import { InternalCertificateAuthoritySchema } from "@app/services/certificate-authority/internal/internal-certificate-authority-schemas";
import { VenafiTppCertificateAuthoritySchema } from "@app/services/certificate-authority/venafi-tpp/venafi-tpp-certificate-authority-schemas";
import { ZeroSslCertificateAuthoritySchema } from "@app/services/certificate-authority/zerossl/zerossl-certificate-authority-schemas";

const CertificateAuthoritySchema = z.discriminatedUnion("type", [
  InternalCertificateAuthoritySchema,
  SanitizedAcmeCertificateAuthoritySchema,
  AzureAdCsCertificateAuthoritySchema,
  ADCSCertificateAuthoritySchema,
  AwsPcaCertificateAuthoritySchema,
  DigiCertCertificateAuthoritySchema,
  GoDaddyCertificateAuthoritySchema,
  ZeroSslCertificateAuthoritySchema,
  AwsAcmPublicCaCertificateAuthoritySchema,
  VenafiTppCertificateAuthoritySchema
]);

export const registerGeneralCertificateAuthorityRouter = async (server: FastifyZodProvider) => {
  server.route({
    method: "GET",
    url: "/quota",
    config: {
      rateLimit: readLimit
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN]),
    schema: {
      operationId: "getCertificateAuthorityQuotaV1",
      tags: [ApiDocsTags.PkiCertificateAuthorities],
      description: "Get certificate authority usage against the plan's limits",
      response: {
        200: z.object({
          certificateAuthorities: z.object({
            used: z.number().int().describe("Certificate authorities of every type currently in use."),
            limit: z.number().int().nullable().describe("The plan's cap, or null when uncapped.")
          }),
          internalCertificateAuthorities: z.object({
            used: z.number().int().describe("Internal certificate authorities currently in use."),
            limit: z.number().int().nullable().describe("The plan's cap, or null when uncapped.")
          })
        })
      }
    },
    handler: async (req) =>
      server.services.certificateAuthority.getCertificateAuthorityQuota(
        { projectId: req.internalCertManagerProjectId },
        req.actor
      )
  });

  server.route({
    method: "GET",
    url: "/",
    config: {
      rateLimit: readLimit
    },
    onRequest: verifyAuth([AuthMode.JWT, AuthMode.IDENTITY_ACCESS_TOKEN, AuthMode.OAUTH]),
    schema: {
      hide: false,
      operationId: "listCertificateAuthoritiesV1General",
      tags: [ApiDocsTags.PkiCertificateAuthorities],
      description: "Get Certificate Authorities",
      querystring: z.object({
        projectId: z.string().optional().describe(openApiHidden()),
        editableOnly: z
          .enum(["true", "false"])
          .optional()
          .transform((val) => val === "true")
          .describe("When true, return only certificate authorities the caller has Edit or Full Access on.")
      }),
      response: {
        200: z.object({
          certificateAuthorities: CertificateAuthoritySchema.array()
        })
      }
    },
    handler: async (req) => {
      const projectId = req.internalCertManagerProjectId;
      const { editableOnly } = req.query;
      const internalCas = await server.services.certificateAuthority.listCertificateAuthoritiesByProjectId(
        {
          projectId,
          type: CaType.INTERNAL,
          editableOnly
        },
        req.actor
      );

      const acmeCas = await server.services.certificateAuthority.listCertificateAuthoritiesByProjectId(
        {
          projectId,
          type: CaType.ACME,
          editableOnly
        },
        req.actor
      );

      const azureAdCsCas = await server.services.certificateAuthority.listCertificateAuthoritiesByProjectId(
        {
          projectId,
          type: CaType.AZURE_AD_CS,
          editableOnly
        },
        req.actor
      );

      const adcsCas = await server.services.certificateAuthority.listCertificateAuthoritiesByProjectId(
        {
          projectId,
          type: CaType.ADCS,
          editableOnly
        },
        req.actor
      );

      const awsPcaCas = await server.services.certificateAuthority.listCertificateAuthoritiesByProjectId(
        {
          projectId,
          type: CaType.AWS_PCA,
          editableOnly
        },
        req.actor
      );

      const digicertCas = await server.services.certificateAuthority.listCertificateAuthoritiesByProjectId(
        {
          projectId,
          type: CaType.DIGICERT,
          editableOnly
        },
        req.actor
      );

      const awsAcmPublicCas = await server.services.certificateAuthority.listCertificateAuthoritiesByProjectId(
        {
          projectId,
          type: CaType.AWS_ACM_PUBLIC_CA,
          editableOnly
        },
        req.actor
      );

      const venafiTppCas = await server.services.certificateAuthority.listCertificateAuthoritiesByProjectId(
        {
          projectId,
          type: CaType.VENAFI_TPP,
          editableOnly
        },
        req.actor
      );

      const godaddyCas = await server.services.certificateAuthority.listCertificateAuthoritiesByProjectId(
        {
          projectId,
          type: CaType.GODADDY,
          editableOnly
        },
        req.actor
      );

      const zerosslCas = await server.services.certificateAuthority.listCertificateAuthoritiesByProjectId(
        {
          projectId,
          type: CaType.ZEROSSL,
          editableOnly
        },
        req.actor
      );

      await server.services.auditLog.createAuditLog({
        ...req.auditLogInfo,
        projectId,
        event: {
          type: EventType.GET_CAS,
          metadata: {
            caIds: [
              ...(internalCas ?? []).map((ca) => ca.id),
              ...(acmeCas ?? []).map((ca) => ca.id),
              ...(azureAdCsCas ?? []).map((ca) => ca.id),
              ...(adcsCas ?? []).map((ca) => ca.id),
              ...(awsPcaCas ?? []).map((ca) => ca.id),
              ...(digicertCas ?? []).map((ca) => ca.id),
              ...(awsAcmPublicCas ?? []).map((ca) => ca.id),
              ...(venafiTppCas ?? []).map((ca) => ca.id),
              ...(godaddyCas ?? []).map((ca) => ca.id),
              ...(zerosslCas ?? []).map((ca) => ca.id)
            ]
          }
        }
      });

      return {
        certificateAuthorities: [
          ...(internalCas ?? []),
          ...(acmeCas ?? []),
          ...(azureAdCsCas ?? []),
          ...(adcsCas ?? []),
          ...(awsPcaCas ?? []),
          ...(digicertCas ?? []),
          ...(awsAcmPublicCas ?? []),
          ...(venafiTppCas ?? []),
          ...(godaddyCas ?? []),
          ...(zerosslCas ?? [])
        ]
      };
    }
  });
};
