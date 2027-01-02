import * as x509 from "@peculiar/x509";
import { z } from "zod";

import { TCertificates, TPkiApplications } from "@app/db/schemas";
import { PermissionDeniedError } from "@app/domains/lib/errors";
import { ApprovalPolicyType } from "@app/domains/platform/approvals/ce/module";
import { EventType } from "@app/ee/services/audit-log/audit-log-types";
import { CertificateSource } from "@app/ee/services/pki-discovery/pki-discovery-types";
import { getConfig } from "@app/lib/config/env";
import { daysToMillisecond } from "@app/lib/dates";
import { BadRequestError, ForbiddenRequestError, NotFoundError } from "@app/lib/errors";
import { pick } from "@app/lib/fn";
import { logger } from "@app/lib/logger";
import { TelemetryEventType } from "@app/lib/telemetry/telemetry-event-type";
import { OrderByDirection } from "@app/lib/types";
import { auditSafeText, slugSchema } from "@app/server/lib/schemas";
import { getTelemetryDistinctId } from "@app/server/lib/telemetry";
import { buildCertManagerApprovalUrl } from "@app/services/approval-policy/pki-approvers/cert-manager-approval-url";
import { CreateAcmeCertificateAuthoritySchema } from "@app/services/certificate-authority/acme/acme-certificate-authority-schemas";
import { CreateADCSCertificateAuthoritySchema } from "@app/services/certificate-authority/adcs/adcs-certificate-authority-schemas";
import { CreateAwsAcmPublicCaCertificateAuthoritySchema } from "@app/services/certificate-authority/aws-acm-public-ca/aws-acm-public-ca-certificate-authority-schemas";
import { CreateAwsPcaCertificateAuthoritySchema } from "@app/services/certificate-authority/aws-pca/aws-pca-certificate-authority-schemas";
import { CreateAzureAdCsCertificateAuthoritySchema } from "@app/services/certificate-authority/azure-ad-cs/azure-ad-cs-certificate-authority-schemas";
import { CaStatus, CaType, InternalCaType } from "@app/services/certificate-authority/certificate-authority-enums";
import {
  assertCaValidityDates,
  getCaKeySourceAuditMetadata
} from "@app/services/certificate-authority/certificate-authority-fns";
import { TCreateCertificateAuthorityDTO } from "@app/services/certificate-authority/certificate-authority-types";
import { validateCaDateField } from "@app/services/certificate-authority/certificate-authority-validators";
import { CreateDigiCertCertificateAuthoritySchema } from "@app/services/certificate-authority/digicert/digicert-certificate-authority-schemas";
import { CreateGcpCasCertificateAuthoritySchema } from "@app/services/certificate-authority/gcp-cas/gcp-cas-certificate-authority-schemas";
import { CreateGoDaddyCertificateAuthoritySchema } from "@app/services/certificate-authority/godaddy/godaddy-certificate-authority-schemas";
import { CreateInternalCertificateAuthoritySchema } from "@app/services/certificate-authority/internal/internal-certificate-authority-schemas";
import { TCreateInternalCertificateAuthorityDTO } from "@app/services/certificate-authority/internal/internal-certificate-authority-types";
import { CreateVenafiTppCertificateAuthoritySchema } from "@app/services/certificate-authority/venafi-tpp/venafi-tpp-certificate-authority-schemas";
import { CreateZeroSslCertificateAuthoritySchema } from "@app/services/certificate-authority/zerossl/zerossl-certificate-authority-schemas";
import {
  certificateAttributesSchema,
  csrSchema,
  pkiDescriptionSchema
} from "@app/services/certificate-common/certificate-constants";
import { certificateNotFoundError } from "@app/services/certificate-common/certificate-errors";
import { certificatePolicyResponseSchema } from "@app/services/certificate-policy/certificate-policy-schemas";
import { TCertificatePolicy } from "@app/services/certificate-policy/certificate-policy-types";
import { ExternalConfigUnionSchema } from "@app/services/certificate-profile/certificate-profile-external-config-schemas";
import { EnrollmentType, IssuerType } from "@app/services/certificate-profile/certificate-profile-types";
import { CertificateRequestStatus } from "@app/services/certificate-request/certificate-request-types";
import {
  CertificateRenewalKeySource,
  TCertificateIssuanceResponse
} from "@app/services/certificate-v3/certificate-v3-types";
import { resolveCurrentCertificateStatus } from "@app/services/certificate/certificate-fns";
import {
  CertificateDeletionStatus,
  CertificateRevocationStatus,
  CertStatus,
  CrlReason
} from "@app/services/certificate/certificate-types";
import { PkiApplicationOrderBy } from "@app/services/pki-application/pki-application-types";
import { CreateAwsCertificateManagerPkiSyncSchema } from "@app/services/pki-sync/aws-certificate-manager";
import { CreateAwsElasticLoadBalancerPkiSyncSchema } from "@app/services/pki-sync/aws-elastic-load-balancer";
import { CreateAwsSecretsManagerPkiSyncSchema } from "@app/services/pki-sync/aws-secrets-manager";
import { CreateAzureKeyVaultPkiSyncSchema } from "@app/services/pki-sync/azure-key-vault";
import { CreateChefPkiSyncSchema } from "@app/services/pki-sync/chef";
import { CreateCloudflareCustomCertificatePkiSyncSchema } from "@app/services/pki-sync/cloudflare-custom-certificate";
import { CreateF5BigIpPkiSyncSchema } from "@app/services/pki-sync/f5-big-ip";
import { CreateGcpCertificateManagerPkiSyncSchema } from "@app/services/pki-sync/gcp-certificate-manager";
import { CreateImpervaPkiSyncSchema } from "@app/services/pki-sync/imperva";
import { CreateKempLoadMasterPkiSyncSchema } from "@app/services/pki-sync/kemp-loadmaster";
import { CreateLinuxServerPkiSyncSchema } from "@app/services/pki-sync/linux-server";
import { CreateNetScalerPkiSyncSchema } from "@app/services/pki-sync/netscaler";
import { CreateNutanixPrismCentralPkiSyncSchema } from "@app/services/pki-sync/nutanix-prism-central";
import {
  PaloAltoNetworksPkiSyncSchemas,
  PaloAltoNetworksSslTlsProfilePkiSyncSchemas
} from "@app/services/pki-sync/palo-alto-networks";
import { HEALTH_CHECK_COMMAND_OPTION_KEY, PkiSync } from "@app/services/pki-sync/pki-sync-enums";
import { POST_SYNC_COMMAND_OPTION_KEY } from "@app/services/pki-sync/pki-sync-post-sync-command-fns";
import { ExportPasswordSchema, PkiSyncFiltersField } from "@app/services/pki-sync/pki-sync-schemas";
import { getPkiSyncTargetHost } from "@app/services/pki-sync/pki-sync-target-host-fns";
import { TCreatePkiSyncDTO } from "@app/services/pki-sync/pki-sync-types";
import { CreateWindowsCertificateStorePkiSyncSchema } from "@app/services/pki-sync/windows-certificate-store";
import { CreateWindowsServerPkiSyncSchema } from "@app/services/pki-sync/windows-server";
import { ProjectFilterType } from "@app/services/project/project-types";

import { createCertificatePolicySchema } from "../../v1/certificate-policy-router";
import { buildCertificateProfileSlugSchema } from "../../v1/certificate-profiles-router";
import { validateDateOrder, validateTtlAndDateFields } from "../../v1/certificate-router";
import { ApplicationNameSchema } from "../../v1/pki-application-router";
import { TMcpToolContext } from "../mcp-tool-fns";

const $findUnknownFields = (schema: z.ZodTypeAny, value: unknown, path: string[] = []): string[] => {
  if (value === null || value === undefined) return [];
  if (schema instanceof z.ZodOptional || schema instanceof z.ZodNullable) {
    return $findUnknownFields(schema.unwrap() as z.ZodTypeAny, value, path);
  }
  if (schema instanceof z.ZodDefault) return $findUnknownFields(schema.removeDefault() as z.ZodTypeAny, value, path);
  if (schema instanceof z.ZodEffects) return $findUnknownFields(schema.innerType() as z.ZodTypeAny, value, path);
  if (schema instanceof z.ZodArray && Array.isArray(value)) {
    return value.flatMap((item, index) =>
      $findUnknownFields(schema.element as z.ZodTypeAny, item, [...path, String(index)])
    );
  }
  if (typeof value !== "object" || Array.isArray(value)) return [];
  const fields = value as Record<string, unknown>;
  if (schema instanceof z.ZodRecord) {
    return Object.entries(fields).flatMap(([key, item]) =>
      $findUnknownFields(schema.valueSchema as z.ZodTypeAny, item, [...path, key])
    );
  }
  if (schema instanceof z.ZodDiscriminatedUnion) {
    const option = (schema.optionsMap as Map<unknown, z.ZodTypeAny>).get(fields[schema.discriminator as string]);
    return option ? $findUnknownFields(option, value, path) : [];
  }
  if (schema instanceof z.ZodUnion) {
    const found = (schema.options as z.ZodTypeAny[]).map((option) => $findUnknownFields(option, value, path));
    return found.every((fieldsOfOption) => fieldsOfOption.length > 0) ? found[0] : [];
  }
  if (schema instanceof z.ZodObject) {
    const shape = schema.shape as z.ZodRawShape;
    return Object.entries(fields).flatMap(([key, item]) =>
      Object.hasOwn(shape, key) ? $findUnknownFields(shape[key], item, [...path, key]) : [[...path, key].join(".")]
    );
  }
  return [];
};

const $rejectUnknownFields = <T extends z.ZodTypeAny>(schema: T) =>
  z.preprocess((input, ctx) => {
    for (const field of $findUnknownFields(schema, input)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: `Unrecognized field "${field}".` });
    }
    return input;
  }, schema);

const CREATE_CERTIFICATE_AUTHORITY_SCHEMAS: Record<CaType, z.ZodTypeAny> = {
  [CaType.INTERNAL]: CreateInternalCertificateAuthoritySchema,
  [CaType.ACME]: CreateAcmeCertificateAuthoritySchema,
  [CaType.AZURE_AD_CS]: CreateAzureAdCsCertificateAuthoritySchema,
  [CaType.ADCS]: CreateADCSCertificateAuthoritySchema,
  [CaType.AWS_PCA]: CreateAwsPcaCertificateAuthoritySchema,
  [CaType.DIGICERT]: CreateDigiCertCertificateAuthoritySchema,
  [CaType.GODADDY]: CreateGoDaddyCertificateAuthoritySchema,
  [CaType.ZEROSSL]: CreateZeroSslCertificateAuthoritySchema,
  [CaType.AWS_ACM_PUBLIC_CA]: CreateAwsAcmPublicCaCertificateAuthoritySchema,
  [CaType.VENAFI_TPP]: CreateVenafiTppCertificateAuthoritySchema,
  [CaType.GCP_CAS]: CreateGcpCasCertificateAuthoritySchema
};

const CREATE_CERTIFICATE_SYNC_SCHEMAS: Record<PkiSync, z.ZodTypeAny> = {
  [PkiSync.AzureKeyVault]: CreateAzureKeyVaultPkiSyncSchema,
  [PkiSync.AwsCertificateManager]: CreateAwsCertificateManagerPkiSyncSchema,
  [PkiSync.AwsSecretsManager]: CreateAwsSecretsManagerPkiSyncSchema,
  [PkiSync.AwsElasticLoadBalancer]: CreateAwsElasticLoadBalancerPkiSyncSchema,
  [PkiSync.Chef]: CreateChefPkiSyncSchema,
  [PkiSync.GcpCertificateManager]: CreateGcpCertificateManagerPkiSyncSchema,
  [PkiSync.CloudflareCustomCertificate]: CreateCloudflareCustomCertificatePkiSyncSchema,
  [PkiSync.NetScaler]: CreateNetScalerPkiSyncSchema,
  [PkiSync.PaloAltoNetworks]: PaloAltoNetworksPkiSyncSchemas.createSchema,
  [PkiSync.PaloAltoNetworksSslTlsProfile]: PaloAltoNetworksSslTlsProfilePkiSyncSchemas.createSchema,
  [PkiSync.F5BigIp]: CreateF5BigIpPkiSyncSchema,
  [PkiSync.KempLoadMaster]: CreateKempLoadMasterPkiSyncSchema,
  [PkiSync.Imperva]: CreateImpervaPkiSyncSchema,
  [PkiSync.LinuxServer]: CreateLinuxServerPkiSyncSchema,
  [PkiSync.WindowsServer]: CreateWindowsServerPkiSyncSchema,
  [PkiSync.WindowsCertificateStore]: CreateWindowsCertificateStorePkiSyncSchema,
  [PkiSync.NutanixPrismCentral]: CreateNutanixPrismCentralPkiSyncSchema
};

const HOST_COMMAND_SYNC_OPTIONS = [POST_SYNC_COMMAND_OPTION_KEY, HEALTH_CHECK_COMMAND_OPTION_KEY] as const;

const MAX_EXPIRES_WITHIN_DAYS = 3650;

const OffsetSchema = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).default(0);
const LimitSchema = z.number().int().min(1).max(100);
const SearchSchema = auditSafeText(z.string().trim().max(255));
const IdSchema = z.string().trim().uuid();
const CertificateIdSchema = IdSchema.describe("The certificate ID, from certificate-manager.search-certificates.");
const ApplicationIdSchema = IdSchema.describe("The application ID, from certificate-manager.list-applications.");
const ApplicationDescriptionSchema = z.string().max(256);

const RequestCertificateAttributesSchema = certificateAttributesSchema
  .omit({ ttl: true })
  .extend({
    notBefore: validateCaDateField.optional(),
    notAfter: validateCaDateField.optional()
  })
  .refine((attributes) => validateDateOrder({ attributes }), "notBefore must be earlier than notAfter");

type TCertificateOutputSource = Pick<
  TCertificates,
  | "id"
  | "commonName"
  | "altNames"
  | "serialNumber"
  | "status"
  | "notBefore"
  | "notAfter"
  | "keyAlgorithm"
  | "caId"
  | "profileId"
  | "applicationId"
  | "revokedAt"
  | "renewedByCertificateId"
> & { caName?: string | null; profileName?: string | null; applicationName?: string | null };

type TCertificateAuthorityOutputSource = {
  id: string;
  name: string;
  type: CaType;
  status: string;
  configuration?: unknown;
};

type TInternalCertificateAuthorityOutputConfiguration = {
  type?: InternalCaType;
  commonName?: string;
  dn?: string | null;
  parentCaId?: string | null;
  notAfter?: string | Date | null;
  keyAlgorithm?: string;
};

const $toCertificateOutput = ({
  id,
  commonName,
  altNames,
  serialNumber,
  status,
  notBefore,
  notAfter,
  keyAlgorithm,
  caId,
  caName,
  profileId,
  profileName,
  applicationId,
  applicationName,
  revokedAt,
  renewedByCertificateId
}: TCertificateOutputSource) => ({
  id,
  commonName,
  altNames,
  serialNumber,
  status,
  notBefore,
  notAfter,
  keyAlgorithm,
  caId,
  caName,
  profileId,
  profileName,
  applicationId,
  applicationName,
  revokedAt,
  renewedByCertificateId
});

// A composite tool has already saved the resource when its next step fails, so the error always names the saved ID.
const $describeFollowUpFailure = (error: unknown, logContext: string) => {
  if (error instanceof PermissionDeniedError) return `${error.message}.`;
  if (error instanceof BadRequestError || error instanceof NotFoundError || error instanceof ForbiddenRequestError)
    return error.message;
  logger.error(error, logContext);
  return "Something went wrong.";
};

const certificatePolicyOutputFields = Object.keys(
  certificatePolicyResponseSchema.omit({ projectId: true }).shape
) as (keyof TCertificatePolicy)[];

const $toCertificatePolicyOutput = (policy: TCertificatePolicy) => pick(policy, certificatePolicyOutputFields);

const $describeApprovalNextStep = (orgId: string, approvalRequestId: string, type: ApprovalPolicyType) => {
  const nextStep = "The request waits for approval in Certificate Manager";
  if (!getConfig().SITE_URL) return `${nextStep}.`;
  return `${nextStep}: ${buildCertManagerApprovalUrl({ id: approvalRequestId, organizationId: orgId, type })}`;
};

const $toApplicationOutput = ({ id, name, description }: TPkiApplications) => ({ id, name, description });

const $toCertificateAuthorityOutput = ({
  id,
  name,
  type,
  status,
  configuration
}: TCertificateAuthorityOutputSource) => {
  if (type !== CaType.INTERNAL) return { id, name, type, status };

  const internalConfiguration = (configuration ?? {}) as TInternalCertificateAuthorityOutputConfiguration;
  return {
    id,
    name,
    type,
    status,
    internalType: internalConfiguration.type,
    commonName: internalConfiguration.commonName,
    dn: internalConfiguration.dn,
    parentCaId: internalConfiguration.parentCaId,
    notAfter: internalConfiguration.notAfter,
    keyAlgorithm: internalConfiguration.keyAlgorithm
  };
};

const $toCertificateRequestOutput = ({
  status,
  certificateRequestId,
  message,
  certificateId,
  serialNumber,
  certificate,
  certificateChain,
  issuingCaCertificate
}: TCertificateIssuanceResponse) => ({
  status,
  certificateRequestId,
  message,
  certificateId: certificateId || undefined,
  serialNumber: serialNumber || undefined,
  certificate: certificate || undefined,
  certificateChain: certificateChain || undefined,
  issuingCaCertificate: issuingCaCertificate || undefined
});

const $withCertificateSearchHint = async <T>(certificateId: string, call: () => Promise<T>) => {
  try {
    return await call();
  } catch (error) {
    if (error instanceof NotFoundError && error.message === certificateNotFoundError({ id: certificateId }).message) {
      throw new NotFoundError({
        message: `Certificate with ID '${certificateId}' not found. Find the right one with certificate-manager.search-certificates.`
      });
    }
    throw error;
  }
};

const $withApplicationListHint = async <T>(applicationId: string, call: () => Promise<T>) => {
  try {
    return await call();
  } catch (error) {
    if (error instanceof NotFoundError && error.message === `Application with id '${applicationId}' not found.`) {
      throw new NotFoundError({
        message: `Application with ID '${applicationId}' not found. Find the right application with certificate-manager.list-applications.`
      });
    }
    throw error;
  }
};

export const registerCertManagerTools = ({
  server,
  req,
  actor,
  auditLogInfo,
  sendEvent,
  registerTool: registerMcpTool
}: TMcpToolContext) => {
  const registerTool = <T extends z.ZodTypeAny>(
    name: string,
    config: { description: string; inputSchema: T; annotations: Parameters<typeof registerMcpTool>[1]["annotations"] },
    run: (args: z.output<T>) => Promise<unknown>
  ) =>
    registerMcpTool<z.ZodEffects<T, z.output<T>>>(
      name,
      { ...config, inputSchema: $rejectUnknownFields(config.inputSchema) },
      run,
      { resolveDenialProjectId: () => server.services.certManagerProjectResolver.getActiveProjectId(req.actor.orgId) }
    );
  const $resolveProjectId = () => server.services.certManagerProjectResolver.resolve(req.actor.orgId);

  registerTool(
    "certificate-manager.list-applications",
    {
      description:
        "List the Certificate Manager applications you can see. Certificates, certificate profiles and certificate syncs belong to an application, so call this first to find the applicationId other tools take. A Certificate Manager admin sees every application, and anyone else the applications they are a member of.",
      inputSchema: z.object({
        search: SearchSchema.optional().describe("Only applications whose name or description contains this text."),
        offset: OffsetSchema.describe("How many applications to skip, for paging."),
        limit: LimitSchema.default(20).describe("How many applications to return, from 1 to 100.")
      }),
      annotations: { readOnlyHint: true }
    },
    async ({ search, offset, limit }) => {
      const projectId = await $resolveProjectId();
      const { applications, total } = await server.services.pkiApplication.listApplications({
        ...actor,
        projectId,
        search,
        offset,
        limit,
        orderBy: PkiApplicationOrderBy.CreatedAt,
        orderDirection: OrderByDirection.DESC
      });

      await server.services.auditLog.createAuditLog({
        ...auditLogInfo,
        projectId,
        event: { type: EventType.LIST_PKI_APPLICATIONS, metadata: { projectId } }
      });

      return {
        applications: applications.map(({ id, name, description, isMember }) => ({ id, name, description, isMember })),
        totalCount: total
      };
    }
  );

  registerTool(
    "certificate-manager.get-application",
    {
      description: "Get a Certificate Manager application's name and description.",
      inputSchema: z.object({ applicationId: ApplicationIdSchema }),
      annotations: { readOnlyHint: true }
    },
    async ({ applicationId }) => {
      const projectId = await $resolveProjectId();
      const application = await $withApplicationListHint(applicationId, () =>
        server.services.pkiApplication.getApplicationById({
          ...actor,
          projectId,
          applicationId
        })
      );

      await server.services.auditLog.createAuditLog({
        ...auditLogInfo,
        projectId,
        event: {
          type: EventType.GET_PKI_APPLICATION,
          metadata: { applicationId: application.id, name: application.name }
        }
      });

      return $toApplicationOutput(application);
    }
  );

  registerTool(
    "certificate-manager.create-application",
    {
      description:
        "Create a Certificate Manager application, which certificates, certificate profiles and certificate syncs belong to. You become its admin.",
      inputSchema: z.object({
        name: ApplicationNameSchema.describe("The application's name: lowercase letters, numbers and hyphens."),
        description: ApplicationDescriptionSchema.optional().describe("What the application is for."),
        profileIds: z
          .array(IdSchema)
          .max(100)
          .optional()
          .describe(
            "Certificate profiles to attach, from certificate-manager.list-profiles, with API enrollment turned on so certificate-manager.request-certificate can request certificates in the application from them."
          )
      }),
      annotations: { readOnlyHint: false, destructiveHint: false }
    },
    async ({ name, description, profileIds }) => {
      const projectId = await $resolveProjectId();
      const application = await server.services.pkiApplication.createApplication({
        ...actor,
        projectId,
        name,
        description,
        profileIds
      });

      await server.services.auditLog.createAuditLog({
        ...auditLogInfo,
        projectId,
        event: {
          type: EventType.CREATE_PKI_APPLICATION,
          metadata: { applicationId: application.id, name: application.name, profileIds }
        }
      });

      await sendEvent({
        event: TelemetryEventType.PkiApplicationCreated,
        distinctId: getTelemetryDistinctId(req),
        organizationId: req.actor.orgId,
        properties: { orgId: req.actor.orgId, projectId, applicationId: application.id }
      });

      const enableApiEnrollment = async (profileId: string, profileIndex: number) => {
        try {
          return await server.services.pkiApplicationEnrollment.setApiEnrollment({
            ...actor,
            projectId,
            applicationId: application.id,
            profileId,
            config: { autoRenew: false }
          });
        } catch (error) {
          const reason = $describeFollowUpFailure(
            error,
            `MCP create-application could not turn on API enrollment [applicationId=${application.id}]`
          );
          throw new BadRequestError({
            message: `Application '${application.name}' was created with ID ${application.id}, but API enrollment was not turned on for certificate profiles ${(profileIds ?? []).slice(profileIndex).join(", ")}: ${reason} Turn on API enrollment for them on the application in Certificate Manager.`,
            error
          });
        }
      };

      for (const [profileIndex, profileId] of (profileIds ?? []).entries()) {
        // eslint-disable-next-line no-await-in-loop
        const apiEnrollment = await enableApiEnrollment(profileId, profileIndex);

        // eslint-disable-next-line no-await-in-loop
        await server.services.auditLog.createAuditLog({
          ...auditLogInfo,
          projectId,
          event: {
            type: EventType.SET_PKI_APPLICATION_API_ENROLLMENT,
            metadata: {
              applicationId: application.id,
              applicationName: apiEnrollment.applicationName,
              profileId,
              autoRenew: apiEnrollment.api.autoRenew,
              renewBeforeDays: apiEnrollment.api.renewBeforeDays
            }
          }
        });

        // eslint-disable-next-line no-await-in-loop
        await sendEvent({
          event: TelemetryEventType.EnrollmentMethodConfigured,
          distinctId: getTelemetryDistinctId(req),
          organizationId: req.actor.orgId,
          properties: { orgId: req.actor.orgId, projectId, enrollmentMethod: EnrollmentType.API }
        });
      }

      return $toApplicationOutput(application);
    }
  );

  registerTool(
    "certificate-manager.update-application",
    {
      description:
        "Rename a Certificate Manager application or change its description. Certificate profiles are attached when an application is created; attach one to an existing application in Certificate Manager.",
      inputSchema: z
        .object({
          applicationId: ApplicationIdSchema,
          name: ApplicationNameSchema.optional().describe(
            "The application's new name: lowercase letters, numbers and hyphens."
          ),
          description: ApplicationDescriptionSchema.nullable()
            .optional()
            .describe("The application's new description, or null to remove it.")
        })
        .refine((data) => data.name !== undefined || data.description !== undefined, {
          message: "At least one of name or description must be provided."
        }),
      annotations: { readOnlyHint: false, destructiveHint: false }
    },
    async ({ applicationId, name, description }) => {
      const projectId = await $resolveProjectId();
      const application = await $withApplicationListHint(applicationId, () =>
        server.services.pkiApplication.updateApplication({
          ...actor,
          projectId,
          applicationId,
          name,
          description
        })
      );

      await server.services.auditLog.createAuditLog({
        ...auditLogInfo,
        projectId,
        event: {
          type: EventType.UPDATE_PKI_APPLICATION,
          metadata: { applicationId: application.id, name: application.name }
        }
      });

      await sendEvent({
        event: TelemetryEventType.PkiApplicationUpdated,
        distinctId: getTelemetryDistinctId(req),
        organizationId: req.actor.orgId,
        properties: { orgId: req.actor.orgId, projectId, applicationId: application.id }
      });

      return $toApplicationOutput(application);
    }
  );

  registerTool(
    "certificate-manager.delete-application",
    {
      description:
        "Delete a Certificate Manager application. Its syncs, approval policies and their requests, and Certificate Manager alerts that target only it are deleted with it. Its certificates stay and are no longer part of an application.",
      inputSchema: z.object({ applicationId: ApplicationIdSchema }),
      annotations: { readOnlyHint: false, destructiveHint: true }
    },
    async ({ applicationId }) => {
      const projectId = await $resolveProjectId();
      const application = await $withApplicationListHint(applicationId, () =>
        server.services.pkiApplication.deleteApplication({
          ...actor,
          projectId,
          applicationId
        })
      );

      await server.services.auditLog.createAuditLog({
        ...auditLogInfo,
        projectId,
        event: {
          type: EventType.DELETE_PKI_APPLICATION,
          metadata: { applicationId: application.id, name: application.name }
        }
      });

      await sendEvent({
        event: TelemetryEventType.PkiApplicationDeleted,
        distinctId: getTelemetryDistinctId(req),
        organizationId: req.actor.orgId,
        properties: { orgId: req.actor.orgId, projectId, applicationId: application.id }
      });

      return $toApplicationOutput(application);
    }
  );

  registerTool(
    "certificate-manager.search-certificates",
    {
      description:
        "Search Certificate Manager certificates by name, status, application, certificate profile or certificate authority, or find the ones that expire soon. Returns each certificate's details without its PEM body or private key; use certificate-manager.get-certificate for the PEM.",
      inputSchema: z.object({
        search: SearchSchema.optional().describe(
          "Text to match against the common name, alternative names and serial number."
        ),
        status: z.nativeEnum(CertStatus).optional().describe("Only certificates with this status."),
        applicationId: IdSchema.optional().describe(
          "Only certificates in this application, from certificate-manager.list-applications. Leaving it out searches every certificate, which only a Certificate Manager role that can read certificates allows, so set it when your access comes from an application."
        ),
        profileId: IdSchema.optional().describe(
          "Only certificates issued from this certificate profile, from certificate-manager.list-profiles."
        ),
        caId: IdSchema.optional().describe(
          "Only certificates issued by this certificate authority, from certificate-manager.list-authorities."
        ),
        expiresWithinDays: z
          .number()
          .int()
          .min(1)
          .max(MAX_EXPIRES_WITHIN_DAYS)
          .optional()
          .describe(
            "Only certificates that expire within this many days, soonest first. Without a status, only active ones."
          ),
        offset: OffsetSchema.describe("How many certificates to skip, for paging."),
        limit: LimitSchema.default(25).describe("How many certificates to return, from 1 to 100.")
      }),
      annotations: { readOnlyHint: true }
    },
    async ({ search, status, applicationId, profileId, caId, expiresWithinDays, offset, limit }) => {
      const projectId = await $resolveProjectId();
      const now = new Date();
      const statusFilter = status ?? (expiresWithinDays ? CertStatus.ACTIVE : undefined);

      const { certificates, totalCount } = await server.services.project.searchCertificatesWithCurrentStatus({
        filter: { projectId, type: ProjectFilterType.ID },
        ...actor,
        offset,
        limit,
        search,
        ...(statusFilter && { status: [statusFilter] }),
        ...(applicationId && { applicationIds: [applicationId] }),
        ...(profileId && { profileIds: [profileId] }),
        ...(caId && { caIds: [caId] }),
        ...(expiresWithinDays !== undefined && {
          notAfterFrom: now,
          notAfterTo: new Date(now.getTime() + daysToMillisecond(expiresWithinDays)),
          sortBy: "notAfter",
          sortOrder: OrderByDirection.ASC
        }),
        excludeFriendlyNameFromSearch: true,
        authorizeByApplicationRoles: true
      });

      return { certificates: certificates.map($toCertificateOutput), totalCount };
    }
  );

  registerTool(
    "certificate-manager.get-certificate",
    {
      description:
        "Get a Certificate Manager certificate's details with its PEM body and chain when known, without its private key: get the key with certificate-manager.get-private-key. A deleted certificate has status deleted, and neither a PEM body nor a private key.",
      inputSchema: z.object({ certificateId: CertificateIdSchema }),
      annotations: { readOnlyHint: true }
    },
    async ({ certificateId }) => {
      const { cert } = await $withCertificateSearchHint(certificateId, () =>
        server.services.certificate.getCert({ id: certificateId, includeDeleted: true, ...actor })
      );

      await server.services.auditLog.createAuditLog({
        ...auditLogInfo,
        projectId: cert.projectId,
        event: {
          type: EventType.GET_CERT,
          metadata: {
            certId: cert.id,
            cn: cert.commonName,
            serialNumber: cert.serialNumber,
            applicationId: cert.applicationId,
            applicationName: cert.applicationName
          }
        }
      });

      if (cert.deletedAt) {
        return { ...$toCertificateOutput(cert), status: resolveCurrentCertificateStatus(cert) };
      }

      const { certificate, certificateChain, applicationName } = await server.services.certificate.getCertBody({
        id: certificateId,
        ...actor
      });

      await server.services.auditLog.createAuditLog({
        ...auditLogInfo,
        projectId: cert.projectId,
        event: {
          type: EventType.GET_CERT_BODY,
          metadata: {
            certId: cert.id,
            cn: cert.commonName,
            serialNumber: cert.serialNumber,
            applicationId: cert.applicationId,
            applicationName
          }
        }
      });

      return {
        ...$toCertificateOutput(cert),
        status: resolveCurrentCertificateStatus(cert),
        certificate,
        certificateChain
      };
    }
  );

  registerTool(
    "certificate-manager.get-private-key",
    {
      description:
        "Get a Certificate Manager certificate's private key as PEM, when Certificate Manager holds one: it generated the key pair or the key was supplied at import. The key goes to this MCP client and the AI model it uses.",
      inputSchema: z.object({ certificateId: CertificateIdSchema }),
      annotations: { readOnlyHint: true }
    },
    async ({ certificateId }) => {
      const { cert, applicationName, certPrivateKey } = await $withCertificateSearchHint(certificateId, () =>
        server.services.certificate.getCertPrivateKey({ id: certificateId, ...actor })
      );

      await server.services.auditLog.createAuditLog({
        ...auditLogInfo,
        projectId: cert.projectId,
        event: {
          type: EventType.GET_CERT_PRIVATE_KEY,
          metadata: {
            certId: cert.id,
            cn: cert.commonName,
            serialNumber: cert.serialNumber,
            applicationId: cert.applicationId,
            applicationName
          }
        }
      });

      await sendEvent({
        event: TelemetryEventType.CertificatePrivateKeyDownloaded,
        distinctId: getTelemetryDistinctId(req),
        organizationId: req.actor.orgId,
        properties: { orgId: req.actor.orgId, projectId: cert.projectId }
      });

      return { certificateId: cert.id, privateKey: certPrivateKey };
    }
  );

  registerTool(
    "certificate-manager.get-request",
    {
      description:
        "Get a certificate request's status, such as pending approval, issued or failed, and the issued certificate's PEM once it is issued, without its private key. No PEM is returned for a deleted certificate, and certificateDeletedAt gives the deletion time when it is known.",
      inputSchema: z.object({
        certificateRequestId: IdSchema.describe(
          "The certificate request ID, from certificate-manager.request-certificate or certificate-manager.renew-certificate."
        )
      }),
      annotations: { readOnlyHint: true }
    },
    async ({ certificateRequestId }) => {
      const { certificateRequest, projectId } = await server.services.certificateRequest.getCertificateFromRequest({
        ...actor,
        certificateRequestId
      });

      await server.services.auditLog.createAuditLog({
        ...auditLogInfo,
        projectId,
        event: {
          type: EventType.GET_CERTIFICATE_REQUEST,
          metadata: {
            certificateRequestId,
            commonName: certificateRequest.commonName ?? undefined,
            status: certificateRequest.status,
            serialNumber: certificateRequest.serialNumber ?? undefined
          }
        }
      });

      return {
        status: certificateRequest.status,
        commonName: certificateRequest.commonName,
        certificateId: certificateRequest.certificateId,
        serialNumber: certificateRequest.serialNumber,
        certificate: certificateRequest.certificate,
        certificateChain: certificateRequest.certificateChain,
        certificateDeletedAt:
          "certificateDeletedAt" in certificateRequest ? certificateRequest.certificateDeletedAt : null,
        errorMessage: certificateRequest.errorMessage,
        pendingMessage: certificateRequest.pendingMessage,
        applicationId: certificateRequest.applicationId,
        applicationName: certificateRequest.applicationName,
        profileName: certificateRequest.profileName,
        createdAt: certificateRequest.createdAt,
        updatedAt: certificateRequest.updatedAt
      };
    }
  );

  registerTool(
    "certificate-manager.list-authorities",
    {
      description:
        "List the Certificate Manager certificate authorities you can see, internal and external, with their status. Use a certificate authority's ID as caId or parentCaId.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true }
    },
    async () => {
      const projectId = await $resolveProjectId();
      const certificateAuthoritiesByType = await Promise.all(
        Object.values(CaType).map(
          (type) =>
            server.services.certificateAuthority.listCertificateAuthoritiesByProjectId(
              { projectId, type },
              req.actor
            ) as Promise<TCertificateAuthorityOutputSource[] | undefined>
        )
      );
      const certificateAuthorities = certificateAuthoritiesByType.flatMap((cas) => cas ?? []);

      await server.services.auditLog.createAuditLog({
        ...auditLogInfo,
        projectId,
        event: { type: EventType.GET_CAS, metadata: { caIds: certificateAuthorities.map((ca) => ca.id) } }
      });

      return certificateAuthorities.map($toCertificateAuthorityOutput);
    }
  );

  registerTool(
    "certificate-manager.list-profiles",
    {
      description:
        "List the Certificate Manager certificate profiles you can see. A certificate is requested from a profile, which names the certificate policy it is issued under and, unless it is self-signed, its certificate authority.",
      inputSchema: z.object({
        search: SearchSchema.optional().describe("Only profiles whose name or description contains this text."),
        applicationId: IdSchema.optional().describe(
          "Only profiles attached to this application, from certificate-manager.list-applications."
        ),
        offset: OffsetSchema.describe("How many profiles to skip, for paging."),
        limit: LimitSchema.default(20).describe("How many profiles to return, from 1 to 100.")
      }),
      annotations: { readOnlyHint: true }
    },
    async ({ search, applicationId, offset, limit }) => {
      const projectId = await $resolveProjectId();
      const { profiles, totalCount } = await server.services.certificateProfile.listProfiles({
        ...actor,
        projectId,
        search,
        applicationId,
        offset,
        limit
      });

      await server.services.auditLog.createAuditLog({
        ...auditLogInfo,
        projectId,
        event: { type: EventType.LIST_CERTIFICATE_PROFILES, metadata: { projectId } }
      });

      return {
        profiles: profiles.map(({ id, slug, description, issuerType, caId, certificatePolicyId }) => ({
          id,
          name: slug,
          description,
          issuerType,
          caId,
          certificatePolicyId
        })),
        totalCount
      };
    }
  );

  registerTool(
    "certificate-manager.list-application-profiles",
    {
      description:
        "List the certificate profiles attached to a Certificate Manager application, with the enrollment methods turned on for each there. certificate-manager.request-certificate needs api.",
      inputSchema: z.object({ applicationId: ApplicationIdSchema }),
      annotations: { readOnlyHint: true }
    },
    async ({ applicationId }) => {
      const projectId = await $resolveProjectId();
      const applicationProfiles = await $withApplicationListHint(applicationId, () =>
        server.services.pkiApplication.listApplicationProfiles({
          ...actor,
          projectId,
          applicationId
        })
      );

      return {
        profiles: applicationProfiles.map(
          ({
            profileId,
            profileSlug,
            profileDescription,
            apiConfigId,
            estConfigId,
            acmeConfigId,
            scepConfigId,
            microsoftAutoenrollmentConfigId
          }) => ({
            id: profileId,
            name: profileSlug,
            description: profileDescription,
            enrollmentMethods: [
              ...(apiConfigId ? [EnrollmentType.API] : []),
              ...(estConfigId ? [EnrollmentType.EST] : []),
              ...(acmeConfigId ? [EnrollmentType.ACME] : []),
              ...(scepConfigId ? [EnrollmentType.SCEP] : []),
              ...(microsoftAutoenrollmentConfigId ? [EnrollmentType.MICROSOFT_AUTOENROLLMENT] : [])
            ]
          })
        )
      };
    }
  );

  registerTool(
    "certificate-manager.list-policies",
    {
      description:
        "List the Certificate Manager certificate policies you can see. A policy sets what a certificate issued under it may contain, such as allowed names, key algorithms and validity.",
      inputSchema: z.object({
        search: SearchSchema.optional().describe("Only policies whose name or description contains this text."),
        offset: OffsetSchema.describe("How many policies to skip, for paging."),
        limit: LimitSchema.default(20).describe("How many policies to return, from 1 to 100.")
      }),
      annotations: { readOnlyHint: true }
    },
    async ({ search, offset, limit }) => {
      const projectId = await $resolveProjectId();
      const { policies, totalCount } = await server.services.certificatePolicy.listPolicies({
        ...actor,
        projectId,
        search,
        offset,
        limit
      });

      await server.services.auditLog.createAuditLog({
        ...auditLogInfo,
        projectId,
        event: { type: EventType.LIST_CERTIFICATE_POLICIES, metadata: { projectId } }
      });

      return {
        policies: policies.map($toCertificatePolicyOutput),
        totalCount
      };
    }
  );

  registerTool(
    "certificate-manager.list-syncs",
    {
      description:
        "List the Certificate Manager certificate syncs you can see, which push certificates to a destination such as AWS Certificate Manager or Azure Key Vault, with their last sync status.",
      inputSchema: z.object({
        applicationId: IdSchema.optional().describe(
          "Only syncs in this application, from certificate-manager.list-applications. Set it when your access comes from an application."
        )
      }),
      annotations: { readOnlyHint: true }
    },
    async ({ applicationId }) => {
      const projectId = await $resolveProjectId();
      const pkiSyncs = await server.services.pkiSync.listPkiSyncsByProjectId({ projectId, applicationId }, req.actor);

      await server.services.auditLog.createAuditLog({
        ...auditLogInfo,
        projectId,
        event: { type: EventType.GET_PKI_SYNCS, metadata: { projectId } }
      });

      return pkiSyncs.map(
        ({
          id,
          name,
          description,
          destination,
          isAutoSyncEnabled,
          applicationId: syncApplicationId,
          applicationName,
          connectionId,
          appConnectionName,
          syncStatus,
          lastSyncMessage,
          lastSyncedAt
        }) => ({
          id,
          name,
          description,
          destination,
          isAutoSyncEnabled,
          applicationId: syncApplicationId,
          applicationName,
          connectionId,
          connectionName: appConnectionName,
          syncStatus,
          lastSyncMessage,
          lastSyncedAt
        })
      );
    }
  );

  registerTool(
    "certificate-manager.request-certificate",
    {
      description:
        "Request a certificate from a Certificate Manager certificate profile. Certificate Manager generates the key pair, or signs your CSR where the profile's certificate authority accepts one. Returns the issued certificate's PEM and chain, or a certificateRequestId while it waits for approval or for an external certificate authority; check it with certificate-manager.get-request. The private key isn't returned: get it with certificate-manager.get-private-key, or send a CSR to keep it with you.",
      inputSchema: z.object({
        profileId: IdSchema.describe(
          "The certificate profile to issue from, from certificate-manager.list-application-profiles: one whose enrollmentMethods include api."
        ),
        applicationId: IdSchema.describe(
          "The application the certificate belongs to: the same application you passed to certificate-manager.list-application-profiles."
        ),
        csr: csrSchema
          .optional()
          .describe("A PEM certificate signing request. Its subject and names are used instead of attributes."),
        ttl: certificateAttributesSchema.shape.ttl.describe(
          "How long the certificate is valid, such as 90d or 1y. Leave it out to use notBefore and notAfter (not with an external CA), or the profile's default."
        ),
        attributes: RequestCertificateAttributesSchema.optional().describe(
          "The certificate's contents when no CSR is sent: commonName, altNames (each a type such as dns_name or ip_address and a value), keyUsages, extendedKeyUsages, keyAlgorithm, signatureAlgorithm, the other subject fields, and notBefore and notAfter as ISO dates. Fields left out take the profile's defaults; send keyAlgorithm and signatureAlgorithm to choose them where the certificate authority allows it."
        )
      }),
      annotations: { readOnlyHint: false, destructiveHint: true }
    },
    async ({ profileId, applicationId, csr, ttl, attributes }) => {
      if (!validateTtlAndDateFields({ attributes: { ...attributes, ttl } })) {
        throw new BadRequestError({
          message: "Set either ttl or notBefore and notAfter, not both."
        });
      }

      const { auditEvent, ...data } = await server.services.certificateV3.requestCertificate({
        ...actor,
        auditLogInfo,
        profileId,
        applicationId,
        csr,
        attributes: { ...attributes, ...(ttl && { ttl }) }
      });

      await server.services.auditLog.createAuditLog({ ...auditLogInfo, projectId: data.projectId, event: auditEvent });

      await sendEvent({
        event: TelemetryEventType.CertificateRequestCreated,
        distinctId: getTelemetryDistinctId(req),
        organizationId: req.actor.orgId,
        properties: { orgId: req.actor.orgId, projectId: data.projectId, applicationId, profileId }
      });

      return $toCertificateRequestOutput(data);
    }
  );

  registerTool(
    "certificate-manager.renew-certificate",
    {
      description:
        "Renew a Certificate Manager certificate. The new certificate keeps the names of the one being renewed, unless you send a CSR where the certificate authority accepts one, which sets its subject, alternative names and key. Returns the new certificate's PEM and chain, or a certificateRequestId while the renewal waits for approval or for an external certificate authority; check it with certificate-manager.get-request. The private key isn't returned: get it with certificate-manager.get-private-key. After a CSR renewal, keep the CSR's private key: certificate-manager.get-private-key can't return it for the renewed certificate.",
      inputSchema: z.object({
        certificateId: CertificateIdSchema,
        renewalKeySource: z
          .nativeEnum(CertificateRenewalKeySource)
          .optional()
          .describe(
            "new generates a new key pair, reuse keeps the current one, and csr signs the CSR you send. Defaults to new."
          ),
        csr: csrSchema.optional().describe("A PEM certificate signing request, when renewalKeySource is csr.")
      }),
      annotations: { readOnlyHint: false, destructiveHint: true }
    },
    async ({ certificateId, renewalKeySource, csr }) => {
      const data = await $withCertificateSearchHint(certificateId, () =>
        server.services.certificateV3.renewCertificate({
          ...actor,
          auditLogInfo,
          certificateId,
          renewalKeySource,
          csr
        })
      );

      await server.services.auditLog.createAuditLog({
        ...auditLogInfo,
        projectId: data.projectId,
        event: {
          type: EventType.RENEW_CERTIFICATE,
          metadata: {
            originalCertificateId: certificateId,
            newCertificateId: data.certificateId || "",
            certificateRequestId: data.certificateRequestId,
            profileName: data.profileName,
            commonName: data.commonName || "",
            ...(data.serialNumber && { serialNumber: data.serialNumber }),
            applicationId: data.applicationId,
            applicationName: data.applicationName,
            renewalKeySource: renewalKeySource ?? CertificateRenewalKeySource.New,
            changedAttributes: data.changedAttributes ?? [],
            status: data.status
          }
        }
      });

      if (data.status !== CertificateRequestStatus.PENDING_APPROVAL) {
        await sendEvent({
          event: TelemetryEventType.CertificateRenewed,
          distinctId: getTelemetryDistinctId(req),
          organizationId: req.actor.orgId,
          properties: { orgId: req.actor.orgId, projectId: data.projectId }
        });
      }

      return $toCertificateRequestOutput(data);
    }
  );

  registerTool(
    "certificate-manager.revoke-certificate",
    {
      description:
        "Revoke a Certificate Manager certificate so it is no longer trusted. This cannot be undone. When the certificate's application requires approval to revoke, it opens an approval request instead and the certificate isn't revoked until the request is approved.",
      inputSchema: z.object({
        certificateId: CertificateIdSchema,
        revocationReason: z.nativeEnum(CrlReason).describe("Why the certificate is revoked.")
      }),
      annotations: { readOnlyHint: false, destructiveHint: true }
    },
    async ({ certificateId, revocationReason }) => {
      const result = await $withCertificateSearchHint(certificateId, () =>
        server.services.certificate.revokeCert({ id: certificateId, ...actor, revocationReason })
      );
      const { cert, applicationName, ca } = result;

      if (result.status === CertificateRevocationStatus.PendingApproval) {
        await server.services.auditLog.createAuditLog({
          ...auditLogInfo,
          projectId: ca.projectId,
          event: {
            type: EventType.REQUEST_CERT_REVOCATION,
            metadata: {
              certId: cert.id,
              cn: cert.commonName,
              serialNumber: cert.serialNumber,
              applicationId: cert.applicationId,
              applicationName,
              revocationReason,
              approvalRequestId: result.approvalRequestId,
              requesterName: result.requesterName,
              requesterEmail: result.requesterEmail,
              approvalPolicyId: result.approvalPolicyId,
              approvalPolicyName: result.approvalPolicyName
            }
          }
        });

        return {
          status: result.status,
          serialNumber: cert.serialNumber,
          approvalRequestId: result.approvalRequestId,
          nextStep: $describeApprovalNextStep(
            req.actor.orgId,
            result.approvalRequestId,
            ApprovalPolicyType.CertRevocation
          )
        };
      }

      await server.services.auditLog.createAuditLog({
        ...auditLogInfo,
        projectId: ca.projectId,
        event: {
          type: EventType.REVOKE_CERT,
          metadata: {
            certId: cert.id,
            cn: cert.commonName,
            serialNumber: cert.serialNumber,
            applicationId: cert.applicationId,
            applicationName,
            revocationReason,
            crlWarning: result.crlWarning
          }
        }
      });

      await sendEvent({
        event: TelemetryEventType.CertificateRevoked,
        distinctId: getTelemetryDistinctId(req),
        organizationId: req.actor.orgId,
        properties: { orgId: req.actor.orgId, projectId: ca.projectId, revocationReason }
      });

      return {
        status: result.status,
        serialNumber: cert.serialNumber,
        revokedAt: result.revokedAt,
        crlWarning: result.crlWarning
      };
    }
  );

  registerTool(
    "certificate-manager.delete-certificate",
    {
      description:
        "Delete a Certificate Manager certificate and its private key. Its details stay in the inventory with a deleted status, and deleting it does not revoke it. When the certificate's application requires approval to delete it, it opens an approval request instead and the certificate isn't deleted until the request is approved.",
      inputSchema: z.object({ certificateId: CertificateIdSchema }),
      annotations: { readOnlyHint: false, destructiveHint: true }
    },
    async ({ certificateId }) => {
      const result = await $withCertificateSearchHint(certificateId, () =>
        server.services.certificate.deleteCert({ id: certificateId, ...actor, auditLogInfo })
      );

      if (result.status === CertificateDeletionStatus.PendingApproval) {
        const { cert, applicationName } = result;
        await server.services.auditLog.createAuditLog({
          ...auditLogInfo,
          projectId: cert.projectId,
          event: {
            type: EventType.REQUEST_CERT_DELETION,
            metadata: {
              certId: cert.id,
              cn: cert.commonName,
              friendlyName: cert.friendlyName,
              serialNumber: cert.serialNumber,
              applicationId: cert.applicationId,
              applicationName,
              approvalRequestId: result.approvalRequestId,
              requesterName: result.requesterName,
              requesterEmail: result.requesterEmail,
              approvalPolicyId: result.approvalPolicyId,
              approvalPolicyName: result.approvalPolicyName
            }
          }
        });

        return {
          status: result.status,
          serialNumber: cert.serialNumber,
          approvalRequestId: result.approvalRequestId,
          nextStep: $describeApprovalNextStep(
            req.actor.orgId,
            result.approvalRequestId,
            ApprovalPolicyType.CertDeletion
          )
        };
      }

      const { deletedCert, applicationName, statusAtDeletion } = result;
      await server.services.auditLog.createAuditLog({
        ...auditLogInfo,
        projectId: deletedCert.projectId,
        event: {
          type: EventType.DELETE_CERT,
          metadata: {
            certId: deletedCert.id,
            cn: deletedCert.commonName,
            friendlyName: deletedCert.friendlyName,
            serialNumber: deletedCert.serialNumber,
            notAfter: deletedCert.notAfter.toISOString(),
            source: (deletedCert.source as CertificateSource | null) ?? CertificateSource.Issued,
            statusAtDeletion,
            applicationId: deletedCert.applicationId,
            applicationName
          }
        }
      });

      await sendEvent({
        event: TelemetryEventType.CertificateDeleted,
        distinctId: getTelemetryDistinctId(req),
        organizationId: req.actor.orgId,
        properties: { orgId: req.actor.orgId, projectId: deletedCert.projectId }
      });

      return { status: result.status, serialNumber: deletedCert.serialNumber };
    }
  );

  registerTool(
    "certificate-manager.create-authority",
    {
      description:
        "Create a Certificate Manager certificate authority. An internal root is issued its certificate right away when configuration.notAfter is set. An internal intermediate with configuration.parentCaId and configuration.notAfter is created and then signed by that parent. An external type connects a certificate authority at a vendor through an existing app connection.",
      inputSchema: z.object({
        type: z.nativeEnum(CaType).describe("The kind of certificate authority, such as internal, acme or aws-pca."),
        name: slugSchema({ field: "name" }).describe(
          "The certificate authority's name: lowercase letters, numbers and hyphens."
        ),
        status: z
          .nativeEnum(CaStatus)
          .optional()
          .describe("Whether an external certificate authority can issue. Defaults to active."),
        hasDeleteProtection: z
          .boolean()
          .optional()
          .describe("Whether the certificate authority is protected from deletion."),
        configuration: z
          .record(z.unknown())
          .describe(
            "The type's settings. For most types they are the configuration inputs in https://infisical.com/docs/api-reference/endpoints/certificate-authorities/<type>/create. For internal: type (root or intermediate), commonName and the other subject fields, keyAlgorithm, notAfter as an ISO date, and parentCaId for an intermediate. External types name an existing app connection and the certificate authority's settings at the vendor. A missing or invalid field is named in the error."
          )
      }),
      annotations: { readOnlyHint: false, destructiveHint: false }
    },
    async ({ type, name, status, hasDeleteProtection, configuration }) => {
      if (type === CaType.INTERNAL && status) {
        throw new BadRequestError({
          message: "Leave out status for an internal certificate authority. It is active once it has a certificate."
        });
      }

      const parsed = $rejectUnknownFields(CREATE_CERTIFICATE_AUTHORITY_SCHEMAS[type]).parse({
        name,
        status: status ?? CaStatus.ACTIVE,
        hasDeleteProtection,
        configuration
      }) as Omit<TCreateCertificateAuthorityDTO, "type" | "projectId">;

      const internalConfiguration =
        type === CaType.INTERNAL
          ? (parsed.configuration as TCreateInternalCertificateAuthorityDTO["configuration"])
          : undefined;
      const parentCaId =
        internalConfiguration?.type === InternalCaType.INTERMEDIATE ? internalConfiguration.parentCaId : undefined;
      const intermediateNotAfter = internalConfiguration?.notAfter;

      if (parentCaId && !intermediateNotAfter) {
        throw new BadRequestError({
          message:
            "Set configuration.notAfter to sign an intermediate certificate authority with its parent, or leave out configuration.parentCaId to create it without a certificate."
        });
      }
      const projectId = await $resolveProjectId();
      if (parentCaId && intermediateNotAfter) {
        assertCaValidityDates(intermediateNotAfter, internalConfiguration?.notBefore);
        await server.services.internalCertificateAuthority.assertParentCanSignIntermediate({
          parentCaId,
          projectId,
          keyAlgorithm: internalConfiguration.keyAlgorithm,
          notBefore: internalConfiguration?.notBefore,
          notAfter: intermediateNotAfter,
          maxPathLength: internalConfiguration?.maxPathLength ?? -1,
          actor: req.actor
        });
      }

      const createdCa = await server.services.certificateAuthority.createCertificateAuthority(
        { ...parsed, projectId, type } as TCreateCertificateAuthorityDTO,
        req.actor
      );

      const { isOcspEnabled, crlValidityDays } = createdCa.configuration as {
        isOcspEnabled?: boolean;
        crlValidityDays?: number;
      };
      await server.services.auditLog.createAuditLog({
        ...auditLogInfo,
        projectId: createdCa.projectId,
        event: {
          type: EventType.CREATE_CA,
          metadata: {
            name: createdCa.name,
            caId: createdCa.id,
            hasDeleteProtection: createdCa.hasDeleteProtection,
            ...getCaKeySourceAuditMetadata(createdCa.configuration),
            ...(typeof isOcspEnabled === "boolean" && { isOcspEnabled }),
            ...(typeof crlValidityDays === "number" && { crlValidityDays })
          }
        }
      });

      await sendEvent({
        event: TelemetryEventType.CaCreated,
        distinctId: getTelemetryDistinctId(req),
        organizationId: req.actor.orgId,
        properties: { caType: type, orgId: req.actor.orgId, projectId: createdCa.projectId }
      });

      if (type !== CaType.INTERNAL) {
        return $toCertificateAuthorityOutput(createdCa as TCertificateAuthorityOutputSource);
      }

      const createdConfiguration = createdCa.configuration as TInternalCertificateAuthorityOutputConfiguration & {
        dn: string;
        activeCaCertId?: string | null;
      };

      const signIntermediate = async (intermediateParentCaId: string, notAfter: string) => {
        try {
          return await server.services.internalCertificateAuthority.generateIntermediateCaCertificate({
            caId: createdCa.id,
            parentCaId: intermediateParentCaId,
            notBefore: internalConfiguration?.notBefore ?? new Date().toISOString(),
            notAfter,
            maxPathLength: internalConfiguration?.maxPathLength ?? -1,
            actor: req.actor
          });
        } catch (error) {
          const reason = $describeFollowUpFailure(
            error,
            `MCP create-authority could not sign the new certificate authority [caId=${createdCa.id}]`
          );
          const isSigned = await server.services.certificateAuthority
            .getCaById({ caId: createdCa.id, actor: req.actor, isInternal: true, isPrimaryRead: true })
            .then(
              (savedCa) => savedCa.status === CaStatus.ACTIVE,
              () => false
            );
          if (isSigned) {
            throw new BadRequestError({
              message: `Certificate authority '${createdCa.name}' was created with ID ${createdCa.id} and signed by its parent, but finishing its setup failed: ${reason}`,
              error
            });
          }
          const recreateStep = createdCa.hasDeleteProtection
            ? "turn off its delete protection in Certificate Manager, delete it with certificate-manager.delete-authority and create it again."
            : "delete it with certificate-manager.delete-authority and create it again.";
          throw new BadRequestError({
            message: `Certificate authority '${createdCa.name}' was created with ID ${createdCa.id}, but its parent did not sign it: ${reason} Fix that, then select Install CA Certificate on it in Certificate Manager, or ${recreateStep}`,
            error
          });
        }
      };

      const signedIntermediate =
        parentCaId && intermediateNotAfter ? await signIntermediate(parentCaId, intermediateNotAfter) : undefined;
      const intermediateCertificate = signedIntermediate && {
        ...signedIntermediate,
        notAfter: new x509.X509Certificate(signedIntermediate.certificate).notAfter.toISOString()
      };

      if (intermediateCertificate) {
        await server.services.auditLog.createAuditLog({
          ...auditLogInfo,
          projectId: createdCa.projectId,
          event: {
            type: EventType.GENERATE_CA_CERTIFICATE,
            metadata: {
              caId: createdCa.id,
              dn: createdConfiguration.dn,
              serialNumber: intermediateCertificate.serialNumber,
              ...(parentCaId && { parentCaId })
            }
          }
        });
      }

      return $toCertificateAuthorityOutput({
        id: createdCa.id,
        name: createdCa.name,
        type,
        status:
          intermediateCertificate || createdConfiguration.activeCaCertId
            ? CaStatus.ACTIVE
            : CaStatus.PENDING_CERTIFICATE,
        configuration: {
          ...createdConfiguration,
          ...(intermediateCertificate && {
            parentCaId,
            notAfter: intermediateCertificate.notAfter
          })
        }
      });
    }
  );

  registerTool(
    "certificate-manager.delete-authority",
    {
      description:
        "Delete a Certificate Manager certificate authority. One with delete protection on, or that a certificate profile issues from, can't be deleted. Its certificates are deleted with it. Deleting it also tries to schedule its signing keys in AWS KMS for deletion, which can be cancelled in AWS KMS within 30 days, and keys on an HSM are not removed. This tool can't turn delete protection off; the user turns it off in Certificate Manager.",
      inputSchema: z.object({
        certificateAuthorityId: IdSchema.describe(
          "The certificate authority ID, from certificate-manager.list-authorities."
        )
      }),
      annotations: { readOnlyHint: false, destructiveHint: true }
    },
    async ({ certificateAuthorityId }) => {
      const caNotFound = () =>
        new NotFoundError({
          message: `Certificate authority with ID '${certificateAuthorityId}' not found. Find the right one with certificate-manager.list-authorities.`
        });
      const throwCaNotFound = (error: unknown): never => {
        throw error instanceof NotFoundError ? caNotFound() : error;
      };
      const existingCa = await server.services.certificateAuthority
        .getCaById({ caId: certificateAuthorityId, actor: req.actor, isInternal: true, isPrimaryRead: true })
        .catch(throwCaNotFound);
      const type = existingCa.internalCa?.id ? CaType.INTERNAL : (existingCa.externalCa?.type as CaType);

      const certificateAuthority = await server.services.certificateAuthority
        .deleteCertificateAuthority({ id: certificateAuthorityId, type }, req.actor)
        .catch(throwCaNotFound);

      await server.services.auditLog.createAuditLog({
        ...auditLogInfo,
        projectId: certificateAuthority.projectId,
        event: {
          type: EventType.DELETE_CA,
          metadata: {
            name: certificateAuthority.name,
            caId: certificateAuthority.id,
            ...getCaKeySourceAuditMetadata(certificateAuthority.configuration)
          }
        }
      });

      await sendEvent({
        event: TelemetryEventType.CaDeleted,
        distinctId: getTelemetryDistinctId(req),
        organizationId: req.actor.orgId,
        properties: { caType: type, orgId: req.actor.orgId, projectId: certificateAuthority.projectId }
      });

      return { id: certificateAuthority.id, name: certificateAuthority.name };
    }
  );

  registerTool(
    "certificate-manager.create-policy",
    {
      description:
        "Create a Certificate Manager certificate policy, which sets what a certificate issued under it may contain: allowed subject fields and alternative names, key usages, algorithms and validity.",
      inputSchema: createCertificatePolicySchema.omit({ projectId: true }),
      annotations: { readOnlyHint: false, destructiveHint: false }
    },
    async (data) => {
      const projectId = await $resolveProjectId();
      const certificatePolicy = await server.services.certificatePolicy.createPolicy({ ...actor, projectId, data });

      await server.services.auditLog.createAuditLog({
        ...auditLogInfo,
        projectId,
        event: {
          type: EventType.CREATE_CERTIFICATE_POLICY,
          metadata: {
            certificatePolicyId: certificatePolicy.id,
            name: certificatePolicy.name,
            projectId: certificatePolicy.projectId,
            allowWildcardCertificates: certificatePolicy.allowWildcardCertificates,
            ...(certificatePolicy.customExtensions && {
              customExtensionOids: certificatePolicy.customExtensions.map((rule) => rule.oid)
            })
          }
        }
      });

      await sendEvent({
        event: TelemetryEventType.CertificatePolicyCreated,
        distinctId: getTelemetryDistinctId(req),
        organizationId: req.actor.orgId,
        properties: { orgId: req.actor.orgId, projectId: certificatePolicy.projectId }
      });

      return $toCertificatePolicyOutput(certificatePolicy);
    }
  );

  registerTool(
    "certificate-manager.delete-policy",
    {
      description: "Delete a Certificate Manager certificate policy.",
      inputSchema: z.object({
        certificatePolicyId: IdSchema.describe("The certificate policy ID, from certificate-manager.list-policies.")
      }),
      annotations: { readOnlyHint: false, destructiveHint: true }
    },
    async ({ certificatePolicyId }) => {
      const certificatePolicy = await server.services.certificatePolicy.deletePolicy({
        ...actor,
        policyId: certificatePolicyId
      });

      await server.services.auditLog.createAuditLog({
        ...auditLogInfo,
        projectId: certificatePolicy.projectId,
        event: {
          type: EventType.DELETE_CERTIFICATE_POLICY,
          metadata: { certificatePolicyId: certificatePolicy.id, name: certificatePolicy.name }
        }
      });

      await sendEvent({
        event: TelemetryEventType.CertificatePolicyDeleted,
        distinctId: getTelemetryDistinctId(req),
        organizationId: req.actor.orgId,
        properties: { orgId: req.actor.orgId, projectId: certificatePolicy.projectId }
      });

      return { id: certificatePolicy.id, name: certificatePolicy.name };
    }
  );

  registerTool(
    "certificate-manager.create-profile",
    {
      description:
        "Create a Certificate Manager certificate profile, which issues certificates under a certificate policy, from a certificate authority or self-signed. Before certificate-manager.request-certificate can use it, attach it to a new application with certificate-manager.create-application, or attach it to an existing application and turn on API enrollment in Certificate Manager.",
      inputSchema: z.object({
        name: buildCertificateProfileSlugSchema("Name").describe(
          "The profile's name: lowercase letters, numbers and hyphens."
        ),
        description: pkiDescriptionSchema.optional().describe("What the profile is for."),
        certificatePolicyId: IdSchema.describe(
          "The certificate policy certificates are issued under, from certificate-manager.list-policies."
        ),
        issuerType: z
          .nativeEnum(IssuerType)
          .default(IssuerType.CA)
          .describe("ca issues from a certificate authority; self-signed issues self-signed certificates."),
        caId: IdSchema.optional().describe(
          "The certificate authority to issue from, from certificate-manager.list-authorities. Required when issuerType is ca."
        ),
        externalConfigs: ExternalConfigUnionSchema.unwrap()
          .unwrap()
          .optional()
          .describe("Settings an external certificate authority needs to issue, such as a certificate template name.")
      }),
      annotations: { readOnlyHint: false, destructiveHint: false }
    },
    async ({ name, description, certificatePolicyId, issuerType, caId, externalConfigs }) => {
      const projectId = await $resolveProjectId();
      const certificateProfile = await server.services.certificateProfile.createProfile({
        ...actor,
        projectId,
        data: { slug: name, description, certificatePolicyId, issuerType, caId, externalConfigs }
      });

      await server.services.auditLog.createAuditLog({
        ...auditLogInfo,
        projectId,
        event: {
          type: EventType.CREATE_CERTIFICATE_PROFILE,
          metadata: {
            certificateProfileId: certificateProfile.id,
            name: certificateProfile.slug,
            projectId: certificateProfile.projectId,
            enrollmentType: certificateProfile.enrollmentType,
            issuerType: certificateProfile.issuerType
          }
        }
      });

      await sendEvent({
        event: TelemetryEventType.CertificateProfileCreated,
        distinctId: getTelemetryDistinctId(req),
        organizationId: req.actor.orgId,
        properties: {
          orgId: req.actor.orgId,
          projectId: certificateProfile.projectId,
          issuerType: certificateProfile.issuerType
        }
      });

      return {
        id: certificateProfile.id,
        name: certificateProfile.slug,
        description: certificateProfile.description,
        issuerType: certificateProfile.issuerType,
        caId: certificateProfile.caId,
        certificatePolicyId: certificateProfile.certificatePolicyId
      };
    }
  );

  registerTool(
    "certificate-manager.delete-profile",
    {
      description: "Delete a Certificate Manager certificate profile.",
      inputSchema: z.object({
        certificateProfileId: IdSchema.describe("The certificate profile ID, from certificate-manager.list-profiles.")
      }),
      annotations: { readOnlyHint: false, destructiveHint: true }
    },
    async ({ certificateProfileId }) => {
      const certificateProfile = await server.services.certificateProfile.deleteProfile({
        ...actor,
        profileId: certificateProfileId
      });

      await server.services.auditLog.createAuditLog({
        ...auditLogInfo,
        projectId: certificateProfile.projectId,
        event: {
          type: EventType.DELETE_CERTIFICATE_PROFILE,
          metadata: { certificateProfileId: certificateProfile.id, name: certificateProfile.slug }
        }
      });

      await sendEvent({
        event: TelemetryEventType.CertificateProfileDeleted,
        distinctId: getTelemetryDistinctId(req),
        organizationId: req.actor.orgId,
        properties: { orgId: req.actor.orgId, projectId: certificateProfile.projectId }
      });

      return { id: certificateProfile.id, name: certificateProfile.slug };
    }
  );

  registerTool(
    "certificate-manager.create-sync",
    {
      description:
        "Create a Certificate Manager certificate sync in an application, which pushes the application's certificates that certificateIds or filters select to a destination through an existing app connection. Auto-sync is on by default, so the first delivery can replace the certificate the destination already has. It can't run commands on a host; set those up in Certificate Manager.",
      inputSchema: z.object({
        destination: z
          .nativeEnum(PkiSync)
          .describe("Where certificates are pushed, such as aws-certificate-manager or azure-key-vault."),
        name: z.string().trim().min(1).max(256).describe("The sync's name."),
        description: pkiDescriptionSchema.optional().describe("What the sync is for."),
        applicationId: IdSchema.describe(
          "The application whose certificates are pushed, from certificate-manager.list-applications."
        ),
        connectionId: IdSchema.describe("The app connection used to reach the destination. Ask the user for its ID."),
        isAutoSyncEnabled: z
          .boolean()
          .optional()
          .describe("Whether certificates are pushed again whenever they change. Defaults to true."),
        certificateIds: z
          .array(IdSchema)
          .max(100)
          .optional()
          .describe(
            "Certificates from certificate-manager.search-certificates that the sync holds, along with their renewals. Without these or filters, the sync holds no certificates."
          ),
        filters: PkiSyncFiltersField,
        destinationConfig: z
          .record(z.unknown())
          .describe(
            "The destination's settings, such as a region or a vault URL. They are the destinationConfig inputs in https://infisical.com/docs/api-reference/endpoints/pki/syncs/<destination>/create. A missing or invalid field is named in the error."
          ),
        syncOptions: z
          .record(z.unknown())
          .optional()
          .describe(
            "The destination's sync options. They are the syncOptions inputs in https://infisical.com/docs/api-reference/endpoints/pki/syncs/<destination>/create, such as certificateNameSchema, which most destinations require (for example {{commonName}}-{{shortCertificateId}}). Host commands are not accepted."
          ),
        credentials: z
          .object({ exportPassword: ExportPasswordSchema })
          .optional()
          .describe(
            "The password of a PKCS#12 or JKS keystore, for a Linux or Windows server destination whose exportFormat is pkcs12 or jks (Windows defaults to pkcs12). Ask the user for it. It is stored encrypted and never returned."
          )
      }),
      annotations: { readOnlyHint: false, destructiveHint: true }
    },
    async ({
      destination,
      name,
      description,
      applicationId,
      connectionId,
      isAutoSyncEnabled,
      certificateIds,
      filters,
      destinationConfig,
      syncOptions,
      credentials
    }) => {
      const hostCommandOption = HOST_COMMAND_SYNC_OPTIONS.find((option) => syncOptions?.[option] !== undefined);
      if (hostCommandOption) {
        throw new BadRequestError({
          message: `syncOptions.${hostCommandOption} can't be set from here. Leave it out, and set host commands in Certificate Manager where the destination supports them.`
        });
      }

      const parsed = $rejectUnknownFields(CREATE_CERTIFICATE_SYNC_SCHEMAS[destination]).parse({
        name,
        description,
        applicationId,
        connectionId,
        isAutoSyncEnabled,
        certificateIds,
        filters,
        destinationConfig,
        syncOptions: syncOptions ?? {},
        ...(credentials && { credentials })
      }) as Omit<TCreatePkiSyncDTO, "destination" | "projectId" | "auditLogInfo">;

      const projectId = await $resolveProjectId();
      const pkiSync = await server.services.pkiSync.createPkiSync(
        { ...parsed, projectId, destination, auditLogInfo },
        req.actor
      );

      const targetHost = getPkiSyncTargetHost(pkiSync.destinationConfig);
      await server.services.auditLog.createAuditLog({
        ...auditLogInfo,
        projectId: pkiSync.projectId,
        event: {
          type: EventType.CREATE_PKI_SYNC,
          metadata: {
            pkiSyncId: pkiSync.id,
            name: pkiSync.name,
            destination,
            connectionId: pkiSync.connectionId,
            connectionName: pkiSync.appConnectionName,
            ...(targetHost && { targetHost }),
            hasCredentials: Boolean(credentials?.exportPassword),
            hasPostSyncCommand: false,
            hasHealthCheckCommand: false,
            hasFilters: Boolean(filters),
            ...(pkiSync.applicationId && { applicationId: pkiSync.applicationId }),
            ...(pkiSync.applicationName && { applicationName: pkiSync.applicationName })
          }
        }
      });

      await sendEvent({
        event: TelemetryEventType.PkiSyncCreated,
        distinctId: getTelemetryDistinctId(req),
        organizationId: req.actor.orgId,
        properties: {
          orgId: req.actor.orgId,
          projectId: pkiSync.projectId,
          destination,
          isAutoSyncEnabled: pkiSync.isAutoSyncEnabled
        }
      });

      return {
        id: pkiSync.id,
        name: pkiSync.name,
        destination: pkiSync.destination,
        applicationId: pkiSync.applicationId,
        connectionId: pkiSync.connectionId,
        isAutoSyncEnabled: pkiSync.isAutoSyncEnabled,
        syncStatus: pkiSync.syncStatus
      };
    }
  );

  registerTool(
    "certificate-manager.delete-sync",
    {
      description:
        "Delete a Certificate Manager certificate sync. Certificates it already pushed stay at the destination.",
      inputSchema: z.object({
        certificateSyncId: IdSchema.describe("The certificate sync ID, from certificate-manager.list-syncs.")
      }),
      annotations: { readOnlyHint: false, destructiveHint: true }
    },
    async ({ certificateSyncId }) => {
      const pkiSync = await server.services.pkiSync.deletePkiSync({ id: certificateSyncId }, req.actor);

      await server.services.auditLog.createAuditLog({
        ...auditLogInfo,
        projectId: pkiSync.projectId,
        event: {
          type: EventType.DELETE_PKI_SYNC,
          metadata: {
            pkiSyncId: pkiSync.id,
            name: pkiSync.name,
            destination: pkiSync.destination,
            ...(pkiSync.applicationId && { applicationId: pkiSync.applicationId }),
            ...(pkiSync.applicationName && { applicationName: pkiSync.applicationName })
          }
        }
      });

      await sendEvent({
        event: TelemetryEventType.PkiSyncDeleted,
        distinctId: getTelemetryDistinctId(req),
        organizationId: req.actor.orgId,
        properties: { orgId: req.actor.orgId, projectId: pkiSync.projectId, destination: pkiSync.destination }
      });

      return { id: pkiSync.id, name: pkiSync.name, destination: pkiSync.destination };
    }
  );
};
