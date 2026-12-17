import { Knex } from "knex";
import { z } from "zod";

import { TCertificateRequests, ProjectType } from "@app/db/schemas";
import {
  ApplicationCertificatePermissionActions,
  ApplicationPermissionSub,
  TApplicationPermissionService
} from "@app/domains/certificates/cert-manager/ce/module";
import type { TActorContext } from "@app/domains/lib/actor-context";
import { TIdentityService } from "@app/domains/platform/machine-identities/ce/module";
import {
  ProjectPermissionCertificateActions,
  ProjectPermissionCertificateProfileActions,
  ProjectPermissionSub,
  TProjectPermissionService
} from "@app/domains/platform/projects/ce/module";
import { TAuditLogServiceFactory } from "@app/ee/services/audit-log/audit-log-types";
import { ActorType } from "@app/lib/auth/actor-types";
import { getProcessedPermissionRules } from "@app/lib/casl/permission-filter-utils";
import { BadRequestError, NotFoundError } from "@app/lib/errors";
import { logger } from "@app/lib/logger";
import { QueueName, TQueueServiceFactory } from "@app/queue";
import { TCertificateAuthorityDALFactory } from "@app/services/certificate-authority/certificate-authority-dal";
import { CaType } from "@app/services/certificate-authority/certificate-authority-enums";
import {
  CaOperationFailureStage,
  CertificateIssuanceOperation,
  domainComponentsSchema,
  resolvedCustomExtensionSchema
} from "@app/services/certificate-common/certificate-constants";
import {
  describeCustomExtensionValue,
  TResolvedCustomExtension
} from "@app/services/certificate-common/certificate-extension-fns";
import { TCertificateProfileDALFactory } from "@app/services/certificate-profile/certificate-profile-dal";
import { TCertificateDALFactory } from "@app/services/certificate/certificate-dal";
import { TCertificateServiceFactory } from "@app/services/certificate/certificate-service";
import { TPkiApplicationDALFactory } from "@app/services/pki-application/pki-application-dal";

import { TDigiCertCertificateAuthorityFns } from "../certificate-authority/digicert/digicert-certificate-authority-fns";
import { TZeroSslCertificateAuthorityFns } from "../certificate-authority/zerossl/zerossl-certificate-authority-fns";
import { TResourceMetadataDALFactory } from "../resource-metadata/resource-metadata-dal";
import { TUserDALFactory } from "../user/user-dal";
import { TCertificateRequestDALFactory } from "./certificate-request-dal";
import {
  attachIssuedCertificate,
  recordApprovedRenewalIssued,
  recordCertificateRequestFailure,
  TRecordCertificateRequestFailureDeps
} from "./certificate-request-fns";
import {
  CertificateRequestStatus,
  TAttachCertificateToRequestDTO,
  TCreateCertificateRequestDTO,
  TGetCertificateFromRequestDTO,
  TGetCertificateRequestDTO,
  TListCertificateRequestsDTO,
  TUpdateCertificateRequestStatusDTO
} from "./certificate-request-types";

type TCertificateRequestServiceFactoryDep = {
  certificateRequestDAL: TCertificateRequestDALFactory;
  certificateDAL: Pick<TCertificateDALFactory, "findById" | "primaryNode">;
  pkiApplicationDAL: Pick<TPkiApplicationDALFactory, "findById">;
  certificateService: Pick<TCertificateServiceFactory, "getCertBody" | "getCertPrivateKey">;
  projectPermissionService: TProjectPermissionService;
  applicationPermissionService: TApplicationPermissionService;
  resourceMetadataDAL: Pick<TResourceMetadataDALFactory, "find" | "insertMany">;
  queueService: Pick<TQueueServiceFactory, "stopJobById" | "cancelActiveJob">;
  userDAL: Pick<TUserDALFactory, "findById">;
  machineIdentityService: Pick<TIdentityService, "findById">;
  certificateProfileDAL: Pick<TCertificateProfileDALFactory, "findById">;
  certificateAuthorityDAL: Pick<TCertificateAuthorityDALFactory, "findById" | "findByIdWithAssociatedCa">;
  auditLogService: Pick<TAuditLogServiceFactory, "createCollapsedAuditLog" | "createAuditLog">;
  digicertFns: Pick<TDigiCertCertificateAuthorityFns, "cancelPendingRequest">;
  zerosslFns: Pick<TZeroSslCertificateAuthorityFns, "cancelPendingRequest">;
  approvalRequestDAL: TRecordCertificateRequestFailureDeps["approvalRequestDAL"];
  approvalPolicyDAL: TRecordCertificateRequestFailureDeps["approvalPolicyDAL"];
  approvalLifecycleService: TRecordCertificateRequestFailureDeps["approvalLifecycleService"];
};

export type TCertificateRequestServiceFactory = ReturnType<typeof certificateRequestServiceFactory>;

const subjectAlternativeNameSchema = z.object({
  type: z.string().max(50),
  value: z.string().max(500)
});

const CA_ORDER_STATE_METADATA_KEYS = [
  "venafiTpp",
  "awsPca",
  "azureAdCs",
  "gcpCas",
  "digicert",
  "digicertDcv",
  "godaddy"
];

const holdsCaOrderState = (metadata: string) => {
  try {
    const parsed = JSON.parse(metadata) as unknown;
    return (
      typeof parsed === "object" &&
      parsed !== null &&
      CA_ORDER_STATE_METADATA_KEYS.some((key) => Object.prototype.hasOwnProperty.call(parsed, key))
    );
  } catch {
    return false;
  }
};

const certificateRequestDataSchema = z
  .object({
    profileId: z.string().uuid().optional(),
    applicationId: z.string().uuid().optional(),
    caId: z.string().uuid().optional(),
    csr: z.string().min(1).optional(),
    commonName: z.string().max(255).optional(),
    altNames: z.array(subjectAlternativeNameSchema).max(100).optional(),
    keyUsages: z.array(z.string()).max(20).optional(),
    extendedKeyUsages: z.array(z.string()).max(20).optional(),
    notBefore: z.date().optional(),
    notAfter: z.date().optional(),
    keyAlgorithm: z.string().max(100).optional(),
    signatureAlgorithm: z.string().max(100).optional(),
    metadata: z
      .string()
      .max(2000)
      .refine((metadata) => !holdsCaOrderState(metadata), {
        message: "metadata can't hold certificate authority order state"
      })
      .optional(),
    certificateId: z.string().optional(),
    basicConstraints: z
      .object({
        isCA: z.boolean(),
        pathLength: z.number().int().min(-1).optional()
      })
      .optional(),
    customExtensions: z.array(resolvedCustomExtensionSchema).optional(),
    ttl: z.string().max(50).optional(),
    enrollmentType: z.string().max(50).optional(),
    organization: z.string().max(255).optional(),
    organizationalUnit: z.string().max(255).optional(),
    country: z.string().max(100).optional(),
    state: z.string().max(255).optional(),
    locality: z.string().max(255).optional(),
    domainComponents: domainComponentsSchema.optional()
  })
  .refine(
    (data) => {
      // Must have either profileId or caId
      return data.profileId || data.caId;
    },
    {
      message: "Either profileId or caId must be provided"
    }
  )
  .refine(
    (data) => {
      // If notAfter is provided, it must be after notBefore
      if (data.notBefore && data.notAfter) {
        return data.notAfter > data.notBefore;
      }
      return true;
    },
    {
      message: "notAfter must be after notBefore"
    }
  )
  .refine(
    (data) => {
      // pathLength should only be set when isCA is true
      if (data.basicConstraints?.pathLength !== undefined && !data.basicConstraints?.isCA) {
        return false;
      }
      return true;
    },
    {
      message: "pathLength can only be set when isCA is true"
    }
  );

const validateCertificateRequestData = (data: unknown) => {
  try {
    return certificateRequestDataSchema.parse(data);
  } catch (error) {
    if (error instanceof z.ZodError) {
      throw new BadRequestError({
        message: `Invalid certificate request data: ${error.errors.map((e) => e.message).join(", ")}`
      });
    }
    throw error;
  }
};

export const certificateRequestServiceFactory = ({
  certificateRequestDAL,
  certificateDAL,
  pkiApplicationDAL,
  certificateService,
  projectPermissionService,
  applicationPermissionService,
  resourceMetadataDAL,
  queueService,
  userDAL,
  machineIdentityService,
  certificateProfileDAL,
  certificateAuthorityDAL,
  auditLogService,
  digicertFns,
  zerosslFns,
  approvalRequestDAL,
  approvalPolicyDAL,
  approvalLifecycleService
}: TCertificateRequestServiceFactoryDep) => {
  const upstreamCancelHandlers: Partial<
    Record<CaType, (args: { caId: string; metadata: string | null | undefined }) => Promise<void>>
  > = {
    [CaType.DIGICERT]: digicertFns.cancelPendingRequest,
    [CaType.ZEROSSL]: zerosslFns.cancelPendingRequest
  };

  const $resolveApplicationName = async (applicationId?: string | null) => {
    if (!applicationId) return null;
    const application = await pkiApplicationDAL.findById(applicationId);
    return application?.name ?? null;
  };

  const createCertificateRequest = async ({
    acmeOrderId,
    actor,
    enrollment,
    projectId,
    tx,
    status,
    internal = false,
    requestedBy,
    ...requestData
  }: TCreateCertificateRequestDTO & { tx?: Knex }) => {
    if (!internal && actor) {
      const permission = await projectPermissionService.getProjectPermission({
        actor,
        projectId,
        type: ProjectType.CertificateManager
      });

      permission.assert({
        action: ProjectPermissionCertificateProfileActions.IssueCert,
        subject: ProjectPermissionSub.CertificateProfiles
      });
    }

    // Validate input data before creating the request
    const validatedData = validateCertificateRequestData(requestData);

    const {
      altNames: altNamesInput,
      domainComponents: domainComponentsInput,
      customExtensions: customExtensionsInput,
      ...restValidatedData
    } = validatedData;

    // Explicitly set createdAt to ensure millisecond precision matches when used in FK references.
    // PostgreSQL's DEFAULT now() has microsecond precision, but JavaScript Date only has millisecond precision.
    // This mismatch causes FK violations when the returned createdAt is used in composite FK references
    // (e.g., resource_metadata referencing the partitioned certificate_requests table).
    const certificateRequest = await certificateRequestDAL.create(
      {
        status,
        projectId,
        acmeOrderId,
        ...restValidatedData,
        altNames: altNamesInput ? JSON.stringify(altNamesInput) : null,
        customExtensions: customExtensionsInput?.length ? JSON.stringify(customExtensionsInput) : null,
        domainComponents:
          domainComponentsInput && domainComponentsInput.length > 0 ? domainComponentsInput.join(",") : null,
        ...(requestedBy && {
          requestedByActorType: requestedBy.actorType,
          requestedByActorId: requestedBy.actorId,
          requestedByActorName: requestedBy.actorName,
          requestedVia: requestedBy.via
        }),
        createdAt: new Date()
      } as Parameters<typeof certificateRequestDAL.create>[0] & { createdAt: Date },
      tx
    );

    return certificateRequest;
  };

  const getCertificateRequest = async ({ actor, projectId, certificateRequestId }: TGetCertificateRequestDTO) => {
    const certificateRequest = await certificateRequestDAL.findById(certificateRequestId);
    if (!certificateRequest) {
      throw new NotFoundError({ message: "Certificate request not found" });
    }

    if (certificateRequest.projectId !== projectId) {
      throw new NotFoundError({ message: "Certificate request not found" });
    }

    const permission = await projectPermissionService.getProjectPermission({
      actor,
      projectId,
      type: ProjectType.CertificateManager
    });

    const metadataRows = await resourceMetadataDAL.find({ certificateRequestId: certificateRequest.id });
    const requestMetadata = metadataRows.map(({ key, value }) => ({ key, value: value || "" }));

    const certSubject = {
      commonName: certificateRequest.commonName ?? undefined,
      altNames: Array.isArray(certificateRequest.altNames)
        ? (certificateRequest.altNames as { type: string; value: string }[]).map((san) => san.value)
        : undefined,
      metadata: requestMetadata
    };

    if (
      !permission.can({
        action: ProjectPermissionCertificateActions.Read,
        subject: ProjectPermissionSub.Certificates,
        fields: certSubject
      })
    ) {
      let allowedByResource = false;
      if (certificateRequest.applicationId) {
        const resourcePermission = await applicationPermissionService.getApplicationPermission({
          actor,
          projectId,
          applicationId: certificateRequest.applicationId
        });
        allowedByResource = resourcePermission.can({
          action: ApplicationCertificatePermissionActions.Read,
          subject: ApplicationPermissionSub.Certificates
        });
      }
      if (!allowedByResource) {
        permission.assert({
          action: ProjectPermissionCertificateActions.Read,
          subject: ProjectPermissionSub.Certificates,
          fields: certSubject
        });
      }
    }

    return certificateRequest;
  };

  const getCertificateFromRequest = async ({ actor, certificateRequestId }: TGetCertificateFromRequestDTO) => {
    const certificateRequest = await certificateRequestDAL.findByIdWithCertificate(certificateRequestId);
    if (!certificateRequest) {
      throw new NotFoundError({ message: "Certificate request not found" });
    }

    const permission = await projectPermissionService.getProjectPermission({
      actor,
      projectId: certificateRequest.projectId,
      type: ProjectType.CertificateManager
    });

    const metadataRows = await resourceMetadataDAL.find({ certificateRequestId: certificateRequest.id });
    const requestMetadata = metadataRows.map(({ key, value }) => ({ key, value: value || "" }));

    const certFromRequestSubject = {
      commonName: certificateRequest.commonName ?? undefined,
      altNames: Array.isArray(certificateRequest.altNames)
        ? (certificateRequest.altNames as { type: string; value: string }[]).map((san) => san.value)
        : undefined,
      metadata: requestMetadata
    };

    if (
      !permission.can({
        action: ProjectPermissionCertificateActions.Read,
        subject: ProjectPermissionSub.Certificates,
        fields: certFromRequestSubject
      })
    ) {
      let allowedByResource = false;
      if (certificateRequest.applicationId) {
        const resourcePermission = await applicationPermissionService.getApplicationPermission({
          actor,
          projectId: certificateRequest.projectId,
          applicationId: certificateRequest.applicationId
        });
        allowedByResource = resourcePermission.can({
          action: ApplicationCertificatePermissionActions.Read,
          subject: ApplicationPermissionSub.Certificates
        });
      }
      if (!allowedByResource) {
        permission.assert({
          action: ProjectPermissionCertificateActions.Read,
          subject: ProjectPermissionSub.Certificates,
          fields: certFromRequestSubject
        });
      }
    }

    const parsedCustomExtensions =
      (certificateRequest.customExtensions as TResolvedCustomExtension[] | null)?.map((extension) => ({
        ...extension,
        displayValue: describeCustomExtensionValue(extension.oid, extension.value) ?? undefined
      })) ?? null;
    const parsedBasicConstraints = certificateRequest.basicConstraints as {
      isCA: boolean;
      pathLength?: number;
    } | null;
    const ownership = {
      applicationId: certificateRequest.applicationId ?? null,
      applicationName: await $resolveApplicationName(certificateRequest.applicationId),
      profileName: certificateRequest.profileName
    };

    // If no certificate is attached, return basic info
    if (!certificateRequest.certificate || certificateRequest.certificate.deletedAt) {
      return {
        certificateRequest: {
          status: certificateRequest.status as CertificateRequestStatus,
          certificate: null,
          certificateChain: null,
          certificateId: certificateRequest.certificate?.id ?? null,
          privateKey: null,
          serialNumber: certificateRequest.certificate?.serialNumber ?? null,
          certificateDeletedAt: certificateRequest.certificate?.deletedAt ?? null,
          errorMessage: certificateRequest.errorMessage || null,
          pendingMessage: certificateRequest.pendingMessage || null,
          commonName: certificateRequest.commonName || null,
          organization: certificateRequest.organization || null,
          organizationalUnit: certificateRequest.organizationalUnit || null,
          country: certificateRequest.country || null,
          state: certificateRequest.state || null,
          locality: certificateRequest.locality || null,
          domainComponents: certificateRequest.domainComponents ? certificateRequest.domainComponents.split(",") : null,
          basicConstraints: parsedBasicConstraints,
          customExtensions: parsedCustomExtensions,
          metadata: requestMetadata,
          ...ownership,
          createdAt: certificateRequest.createdAt,
          updatedAt: certificateRequest.updatedAt
        },
        projectId: certificateRequest.projectId
      };
    }

    // Get certificate body (PEM data)
    const certBody = await certificateService.getCertBody({
      id: certificateRequest.certificate.id,
      actor
    });

    let canReadPrivateKey: boolean;
    if (certificateRequest.applicationId) {
      const resourcePermission = await applicationPermissionService.getApplicationPermission({
        actor,
        projectId: certificateRequest.projectId,
        applicationId: certificateRequest.applicationId
      });
      canReadPrivateKey = resourcePermission.can({
        action: ApplicationCertificatePermissionActions.ReadPrivateKey,
        subject: ApplicationPermissionSub.Certificates
      });
    } else {
      canReadPrivateKey = permission.can({
        action: ProjectPermissionCertificateActions.ReadPrivateKey,
        subject: ProjectPermissionSub.Certificates,
        fields: {
          commonName: certificateRequest.commonName ?? undefined,
          altNames: Array.isArray(certificateRequest.altNames)
            ? (certificateRequest.altNames as { type: string; value: string }[]).map((san) => san.value)
            : undefined,
          metadata: requestMetadata
        }
      });
    }

    let privateKey: string | null = null;
    if (canReadPrivateKey) {
      try {
        const certPrivateKey = await certificateService.getCertPrivateKey({
          id: certificateRequest.certificate.id,
          actor
        });
        privateKey = certPrivateKey.certPrivateKey;
      } catch (error) {
        privateKey = null;
      }
    }

    return {
      certificateRequest: {
        status: certificateRequest.status as CertificateRequestStatus,
        certificate: certBody.certificate,
        certificateChain: certBody.certificateChain ?? null,
        certificateId: certificateRequest.certificate.id,
        privateKey,
        serialNumber: certificateRequest.certificate.serialNumber,
        errorMessage: certificateRequest.errorMessage || null,
        pendingMessage: certificateRequest.pendingMessage || null,
        commonName: certificateRequest.commonName || null,
        organization: certificateRequest.organization || null,
        organizationalUnit: certificateRequest.organizationalUnit || null,
        country: certificateRequest.country || null,
        state: certificateRequest.state || null,
        locality: certificateRequest.locality || null,
        domainComponents: certificateRequest.domainComponents ? certificateRequest.domainComponents.split(",") : null,
        basicConstraints: parsedBasicConstraints,
        customExtensions: parsedCustomExtensions,
        metadata: requestMetadata,
        ...ownership,
        createdAt: certificateRequest.createdAt,
        updatedAt: certificateRequest.updatedAt
      },
      projectId: certificateRequest.projectId
    };
  };

  const recordIssuanceFailure = (
    certificateRequest: TCertificateRequests,
    options: {
      operation?: CertificateIssuanceOperation;
      originalCertificateId?: string;
      error?: unknown;
      failureStage?: CaOperationFailureStage;
      notifyApprovers?: boolean;
    } = {}
  ) =>
    recordCertificateRequestFailure(
      {
        auditLogService,
        certificateAuthorityDAL,
        certificateProfileDAL,
        pkiApplicationDAL,
        approvalRequestDAL,
        approvalPolicyDAL,
        approvalLifecycleService
      },
      { certificateRequest, ...options }
    );

  const updateCertificateRequestStatus = async ({
    certificateRequestId,
    status,
    errorMessage,
    operation,
    originalCertificateId,
    error,
    failureStage
  }: TUpdateCertificateRequestStatusDTO) => {
    const certificateRequest = await certificateRequestDAL.findById(certificateRequestId);
    if (!certificateRequest) {
      throw new NotFoundError({ message: "Certificate request not found" });
    }

    const updated = await certificateRequestDAL.transitionFromPending(certificateRequestId, status, errorMessage);
    // A null result means the request already left pending, so its failure was recorded then.
    if (updated && status === CertificateRequestStatus.FAILED) {
      // A background job failed it, so nobody who approved it would hear about it otherwise.
      await recordIssuanceFailure(updated, {
        operation,
        originalCertificateId,
        error,
        failureStage,
        notifyApprovers: true
      });
    }
    return updated;
  };

  const attachCertificateToRequest = async ({
    certificateRequestId,
    certificateId
  }: TAttachCertificateToRequestDTO) => {
    const certificateRequest = await certificateRequestDAL.findById(certificateRequestId);
    if (!certificateRequest) {
      throw new NotFoundError({ message: "Certificate request not found" });
    }

    const certificate = await certificateDAL.findById(certificateId);
    if (!certificate) {
      throw new NotFoundError({ message: "Certificate not found" });
    }

    return attachIssuedCertificate(
      {
        auditLogService,
        approvalRequestDAL,
        approvalPolicyDAL,
        certificateDAL,
        certificateProfileDAL,
        pkiApplicationDAL,
        certificateRequestDAL
      },
      { certificateRequestId, certificateId }
    );
  };

  const listCertificateRequests = async ({
    actor,
    projectId,
    offset = 0,
    limit = 20,
    search,
    status,
    fromDate,
    toDate,
    profileIds,
    applicationId,
    sortBy,
    sortOrder,
    metadataFilter
  }: TListCertificateRequestsDTO) => {
    let processedRules: ReturnType<typeof getProcessedPermissionRules> | undefined;
    let allowedByResource = false;

    if (applicationId && (actor.principal.type === ActorType.USER || actor.principal.type === ActorType.IDENTITY)) {
      const resourcePermission = await applicationPermissionService.getApplicationPermission({
        actor,
        projectId,
        applicationId
      });
      if (
        resourcePermission.can({
          action: ApplicationCertificatePermissionActions.Read,
          subject: ApplicationPermissionSub.Certificates
        })
      ) {
        allowedByResource = true;
      }
    }

    if (!allowedByResource) {
      const projectPermission = await projectPermissionService.getProjectPermission({
        actor,
        projectId,
        type: ProjectType.CertificateManager
      });
      projectPermission.assert({
        action: ProjectPermissionCertificateActions.Read,
        subject: ProjectPermissionSub.Certificates
      });
      processedRules = getProcessedPermissionRules(
        projectPermission.toAbility(),
        ProjectPermissionCertificateActions.Read,
        ProjectPermissionSub.Certificates
      );
    }

    const options: Parameters<typeof certificateRequestDAL.findByProjectIdWithCertificate>[1] = {
      offset,
      limit,
      search,
      status,
      fromDate,
      toDate,
      profileIds,
      applicationId,
      sortBy,
      sortOrder,
      metadataFilter
    };

    const [certificateRequests, totalCount] = await Promise.all([
      certificateRequestDAL.findByProjectIdWithCertificate(projectId, options, processedRules),
      certificateRequestDAL.countByProjectId(projectId, options, processedRules)
    ]);

    const mappedCertificateRequests = certificateRequests.map(
      ({ encryptedPrivateKey: _encryptedPrivateKey, ...request }) => ({
        ...request,
        status: request.status as CertificateRequestStatus
      })
    );

    return {
      certificateRequests: mappedCertificateRequests,
      totalCount
    };
  };

  const cancelCertificateRequest = async ({
    actor,
    certificateRequestId
  }: {
    actor: TActorContext;
    certificateRequestId: string;
  }) => {
    const certificateRequest = await certificateRequestDAL.findById(certificateRequestId);
    if (!certificateRequest) {
      throw new NotFoundError({ message: "Certificate request not found" });
    }

    const permission = await projectPermissionService.getProjectPermission({
      actor,
      projectId: certificateRequest.projectId,
      type: ProjectType.CertificateManager
    });

    const requestMetadata = (await resourceMetadataDAL.find({ certificateRequestId: certificateRequest.id })).map(
      ({ key, value }) => ({ key, value: value || "" })
    );

    let allowedByResource = false;
    if (certificateRequest.applicationId) {
      const resourcePermission = await applicationPermissionService.getApplicationPermission({
        actor,
        projectId: certificateRequest.projectId,
        applicationId: certificateRequest.applicationId
      });
      allowedByResource = resourcePermission.can({
        action: ApplicationCertificatePermissionActions.Edit,
        subject: ApplicationPermissionSub.Certificates
      });
    }
    if (!allowedByResource) {
      permission.assert({
        action: ProjectPermissionCertificateActions.Edit,
        subject: ProjectPermissionSub.Certificates,
        fields: {
          commonName: certificateRequest.commonName ?? undefined,
          altNames: Array.isArray(certificateRequest.altNames)
            ? (certificateRequest.altNames as { type: string; value: string }[]).map((san) => san.value)
            : undefined,
          metadata: requestMetadata
        }
      });
    }

    const previousStatus = certificateRequest.status as CertificateRequestStatus;
    const previousPendingMessage = certificateRequest.pendingMessage ?? null;

    if (
      certificateRequest.status !== CertificateRequestStatus.PENDING &&
      certificateRequest.status !== CertificateRequestStatus.PENDING_VALIDATION
    ) {
      return {
        certificateRequest,
        projectId: certificateRequest.projectId,
        cancelled: false,
        previousStatus,
        previousPendingMessage,
        applicationId: certificateRequest.applicationId ?? null,
        applicationName: await $resolveApplicationName(certificateRequest.applicationId)
      };
    }

    let actorLabel = "user";
    if (actor.principal.type === ActorType.USER) {
      const user = await userDAL.findById(actor.principal.id);
      const name = user
        ? `${user.firstName || ""} ${user.lastName || ""}`.trim() || user.username || user.email || ""
        : "";
      actorLabel = name ? `user ${name}` : "user";
    } else if (actor.principal.type === ActorType.IDENTITY) {
      const identity = await machineIdentityService.findById(actor.principal.id);
      actorLabel = identity?.name ? `identity ${identity.name}` : "identity";
    }

    const ca = certificateRequest.caId
      ? await certificateAuthorityDAL.findByIdWithAssociatedCa(certificateRequest.caId)
      : null;

    const cancelUpstream = ca?.externalCa?.type ? upstreamCancelHandlers[ca.externalCa.type as CaType] : undefined;

    if (previousStatus === CertificateRequestStatus.PENDING_VALIDATION && certificateRequest.caId && cancelUpstream) {
      await cancelUpstream({
        caId: certificateRequest.caId,
        metadata: certificateRequest.metadata
      });
    }

    let updated: TCertificateRequests | null;
    if (previousStatus === CertificateRequestStatus.PENDING && cancelUpstream) {
      updated = await certificateRequestDAL.transitionFromPending(
        certificateRequestId,
        CertificateRequestStatus.FAILED,
        `Cancelled by ${actorLabel}`,
        undefined,
        { fromStatuses: [CertificateRequestStatus.PENDING] }
      );
      if (!updated) {
        const refreshed = await certificateRequestDAL.findById(certificateRequestId, certificateDAL.primaryNode());
        if (refreshed?.status === CertificateRequestStatus.PENDING_VALIDATION && refreshed.caId) {
          await cancelUpstream({
            caId: refreshed.caId,
            metadata: refreshed.metadata
          });
          updated = await certificateRequestDAL.transitionFromPending(
            certificateRequestId,
            CertificateRequestStatus.FAILED,
            `Cancelled by ${actorLabel}`,
            undefined,
            { fromStatuses: [CertificateRequestStatus.PENDING_VALIDATION] }
          );
        }
      }
    } else {
      updated = await certificateRequestDAL.transitionFromPending(
        certificateRequestId,
        CertificateRequestStatus.FAILED,
        `Cancelled by ${actorLabel}`
      );
    }

    if (!updated) {
      const refreshed = await certificateRequestDAL.findById(certificateRequestId);
      return {
        certificateRequest: refreshed,
        projectId: certificateRequest.projectId,
        cancelled: false,
        previousStatus,
        previousPendingMessage,
        applicationId: certificateRequest.applicationId ?? null,
        applicationName: await $resolveApplicationName(certificateRequest.applicationId)
      };
    }

    const jobId = `certificate-issuance-${certificateRequestId}`;

    try {
      const signalled = queueService.cancelActiveJob(
        QueueName.CertificateIssuance,
        jobId,
        `Cancelled by ${actorLabel}`
      );
      logger.info(
        `Issued cancellation signal to issuance worker [certificateRequestId=${certificateRequestId}] [signalled=${signalled}]`
      );
    } catch (error) {
      logger.warn(
        error,
        `Failed to signal active issuance job during cancellation [certificateRequestId=${certificateRequestId}]`
      );
    }

    try {
      await queueService.stopJobById(QueueName.CertificateIssuance, jobId);
    } catch (error) {
      logger.warn(
        error,
        `Failed to stop issuance job during cancellation [certificateRequestId=${certificateRequestId}]`
      );
    }

    return {
      certificateRequest: updated,
      projectId: certificateRequest.projectId,
      cancelled: true,
      previousStatus,
      previousPendingMessage,
      applicationId: certificateRequest.applicationId ?? null,
      applicationName: await $resolveApplicationName(certificateRequest.applicationId)
    };
  };

  const recordApprovedRenewalIssuedForRequest = ({
    certificateRequest,
    certificateId
  }: {
    certificateRequest: TCertificateRequests;
    certificateId: string;
  }) =>
    recordApprovedRenewalIssued(
      {
        auditLogService,
        approvalRequestDAL,
        approvalPolicyDAL,
        certificateDAL,
        certificateProfileDAL,
        pkiApplicationDAL
      },
      { certificateRequest, certificateId }
    );

  return {
    createCertificateRequest,
    getCertificateRequest,
    getCertificateFromRequest,
    updateCertificateRequestStatus,
    recordIssuanceFailure,
    attachCertificateToRequest,
    recordApprovedRenewalIssued: recordApprovedRenewalIssuedForRequest,
    cancelCertificateRequest,
    listCertificateRequests
  };
};
