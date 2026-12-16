import { TableName, ProjectType, ResourceType } from "@app/db/schemas";
import {
  PkiResourcePermissionActions,
  TPkiResourcePermissionService
} from "@app/domains/certificates/cert-manager/ce/module";
import type { TActorContext } from "@app/domains/lib/actor-context";
import type { TAlertLifecycleService } from "@app/domains/platform/alerting/ce/module";
import {
  TGatewayConnectionService,
  TGatewayReadService,
  TGatewayRoutingService
} from "@app/domains/platform/gateway/ce/module";
import { TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";
import { TKmsDataKeyService, TKmsKeyService } from "@app/domains/platform/kms-core/ce/module";
import {
  Meter,
  PlanFeature,
  PlanLimit,
  PlanProduct,
  TLicenseService,
  TUsageMeteringService
} from "@app/domains/platform/license/ce/module";
import {
  ProjectPermissionCertificateActions,
  ProjectPermissionCertificateAuthorityActions,
  ProjectPermissionSub,
  TProjectPermissionService
} from "@app/domains/platform/projects/ce/module";
import { TAuditLogServiceFactory } from "@app/ee/services/audit-log/audit-log-types";
import { TKeyStoreFactory } from "@app/keystore/keystore";
import { getProcessedPermissionRules } from "@app/lib/casl/permission-filter-utils";
import { BadRequestError, NotFoundError } from "@app/lib/errors";
import { TActorInput } from "@app/lib/types";
import { TQueueServiceFactory } from "@app/queue";
import { isInstanceWidePkiQuota } from "@app/services/certificate-common/certificate-quota-scope";
import { assertPkiResourceInActorOrg } from "@app/services/certificate-common/pki-org-scope-fns";
import { TOidcIssuerServiceFactory } from "@app/services/oidc-issuer/oidc-issuer-service";
import { TPkiApplicationDALFactory } from "@app/services/pki-application/pki-application-dal";
import { assertPkiResourceAccess } from "@app/services/pki-resource-access/assert-pki-resource-access";
import type { TPkiResourceAccessService } from "@app/services/pki-resource-access/pki-resource-access-service";

import { TAppConnectionDALFactory } from "../app-connection/app-connection-dal";
import { TAppConnectionServiceFactory } from "../app-connection/app-connection-service";
import { TCertificateProfileDALFactory } from "../certificate-profile/certificate-profile-dal";
import { TCertificateRequestDALFactory } from "../certificate-request/certificate-request-dal";
import {
  attachIssuedCertificate,
  recordApprovedRenewalIssued,
  recordCertificateRequestFailure,
  TRecordCertificateRequestFailureDeps
} from "../certificate-request/certificate-request-fns";
import {
  CertificateRequestStatus,
  TAttachCertificateToRequestDTO,
  TUpdateCertificateRequestStatusDTO
} from "../certificate-request/certificate-request-types";
import { TCertificateSyncDALFactory } from "../certificate-sync/certificate-sync-dal";
import { TCertificateAlertEventEmitter } from "../certificate/certificate-alert-events";
import { TCertificateBodyDALFactory } from "../certificate/certificate-body-dal";
import { TCertificateDALFactory } from "../certificate/certificate-dal";
import { TCertificateSecretDALFactory } from "../certificate/certificate-secret-dal";
import { CrlReason } from "../certificate/certificate-types";
import { TPkiAlertV2QueueServiceFactory } from "../pki-alert-v2/pki-alert-v2-queue";
import { TPkiSubscriberDALFactory } from "../pki-subscriber/pki-subscriber-dal";
import { TPkiSyncDALFactory } from "../pki-sync/pki-sync-dal";
import { TPkiSyncQueueFactory } from "../pki-sync/pki-sync-queue";
import { TRenewedCertificateSyncDAL } from "../pki-sync/pki-sync-utils";
import { TProjectDALFactory } from "../project/project-dal";
import { TResourceMetadataDALFactory } from "../resource-metadata/resource-metadata-dal";
import { TTelemetryServiceFactory } from "../telemetry/telemetry-service";
import {
  AcmeCertificateAuthorityFns,
  castDbEntryToAcmeCertificateAuthority
} from "./acme/acme-certificate-authority-fns";
import {
  TCreateAcmeCertificateAuthorityDTO,
  TUpdateAcmeCertificateAuthorityDTO
} from "./acme/acme-certificate-authority-types";
import {
  ADCSCertificateAuthorityFns,
  castDbEntryToADCSCertificateAuthority
} from "./adcs/adcs-certificate-authority-fns";
import {
  TCreateADCSCertificateAuthorityDTO,
  TUpdateADCSCertificateAuthorityDTO
} from "./adcs/adcs-certificate-authority-types";
import { TAsyncIssuedCertificateSettingsDeps } from "./async-issued-certificate-fns";
import {
  AwsAcmPublicCaCertificateAuthorityFns,
  castDbEntryToAwsAcmPublicCaCertificateAuthority
} from "./aws-acm-public-ca/aws-acm-public-ca-certificate-authority-fns";
import {
  TCreateAwsAcmPublicCaCertificateAuthorityDTO,
  TUpdateAwsAcmPublicCaCertificateAuthorityDTO
} from "./aws-acm-public-ca/aws-acm-public-ca-certificate-authority-types";
import {
  AwsPcaCertificateAuthorityFns,
  castDbEntryToAwsPcaCertificateAuthority
} from "./aws-pca/aws-pca-certificate-authority-fns";
import {
  TCreateAwsPcaCertificateAuthorityDTO,
  TUpdateAwsPcaCertificateAuthorityDTO
} from "./aws-pca/aws-pca-certificate-authority-types";
import {
  AzureAdCsCertificateAuthorityFns,
  castDbEntryToAzureAdCsCertificateAuthority
} from "./azure-ad-cs/azure-ad-cs-certificate-authority-fns";
import {
  TCreateAzureAdCsCertificateAuthorityDTO,
  TUpdateAzureAdCsCertificateAuthorityDTO
} from "./azure-ad-cs/azure-ad-cs-certificate-authority-types";
import { isExternalCaKeySource } from "./ca-key-source/ca-key-source-fns";
import type { TCaKeySourceServiceFactory } from "./ca-key-source/ca-key-source-service";
import { TCertificateAuthorityDALFactory } from "./certificate-authority-dal";
import { CaType } from "./certificate-authority-enums";
import { caNotFoundError, caTypeMismatchError, unsupportedCaTypeError } from "./certificate-authority-errors";
import {
  assertCaNotDeleteProtected,
  assertNoCertificateProfilesUsingCa,
  deleteCaAndReleaseExternalKey
} from "./certificate-authority-fns";
import { CERTIFICATE_AUTHORITIES_TYPE_MAP } from "./certificate-authority-maps";
import { assertCertificateAuthorityQuota } from "./certificate-authority-quota-fns";
import { TCertificateAuthoritySecretDALFactory } from "./certificate-authority-secret-dal";
import {
  TCertificateAuthority,
  TCreateCertificateAuthorityDTO,
  TDeprecatedUpdateCertificateAuthorityDTO,
  TUpdateCertificateAuthorityDTO
} from "./certificate-authority-types";
import { DigiCertProcessorOutcome } from "./digicert/digicert-certificate-authority-enums";
import {
  castDbEntryToDigiCertCertificateAuthority,
  DigiCertCertificateAuthorityFns
} from "./digicert/digicert-certificate-authority-fns";
import {
  processDigiCertPendingValidationRequest,
  TProcessDigiCertRequestResult
} from "./digicert/digicert-certificate-authority-processor";
import {
  TCreateDigiCertCertificateAuthorityDTO,
  TUpdateDigiCertCertificateAuthorityDTO
} from "./digicert/digicert-certificate-authority-types";
import { TExternalCertificateAuthorityDALFactory } from "./external-certificate-authority-dal";
import {
  castDbEntryToGcpCasCertificateAuthority,
  GcpCasCertificateAuthorityFns
} from "./gcp-cas/gcp-cas-certificate-authority-fns";
import {
  TCreateGcpCasCertificateAuthorityDTO,
  TUpdateGcpCasCertificateAuthorityDTO
} from "./gcp-cas/gcp-cas-certificate-authority-types";
import {
  castDbEntryToGoDaddyCertificateAuthority,
  GoDaddyCertificateAuthorityFns
} from "./godaddy/godaddy-certificate-authority-fns";
import {
  processGoDaddyPendingValidationRequest,
  TProcessGoDaddyRequestResult
} from "./godaddy/godaddy-certificate-authority-processor";
import {
  TCreateGoDaddyCertificateAuthorityDTO,
  TUpdateGoDaddyCertificateAuthorityDTO
} from "./godaddy/godaddy-certificate-authority-types";
import { TInternalCertificateAuthorityServiceFactory } from "./internal/internal-certificate-authority-service";
import { TCreateInternalCertificateAuthorityDTO } from "./internal/internal-certificate-authority-types";
import {
  castDbEntryToVenafiTppCertificateAuthority,
  VenafiTppCertificateAuthorityFns
} from "./venafi-tpp/venafi-tpp-certificate-authority-fns";
import {
  TCreateVenafiTppCertificateAuthorityDTO,
  TUpdateVenafiTppCertificateAuthorityDTO
} from "./venafi-tpp/venafi-tpp-certificate-authority-types";
import {
  castDbEntryToZeroSslCertificateAuthority,
  ZeroSslCertificateAuthorityFns
} from "./zerossl/zerossl-certificate-authority-fns";
import {
  processZeroSslPendingValidationRequest,
  TProcessZeroSslRequestResult
} from "./zerossl/zerossl-certificate-authority-processor";
import {
  TCreateZeroSslCertificateAuthorityDTO,
  TUpdateZeroSslCertificateAuthorityDTO
} from "./zerossl/zerossl-certificate-authority-types";

type TCertificateAuthorityServiceFactoryDep = {
  alertLifecycleService: Pick<TAlertLifecycleService, "within">;
  appConnectionDAL: Pick<TAppConnectionDALFactory, "findById" | "update" | "updateById" | "findExistingIdsForKeyShare">;
  appConnectionService: Pick<TAppConnectionServiceFactory, "validateAppConnectionUsageById">;
  certificateAuthorityDAL: Pick<
    TCertificateAuthorityDALFactory,
    | "transaction"
    | "primaryNode"
    | "create"
    | "find"
    | "findById"
    | "updateById"
    | "delete"
    | "findOne"
    | "findByIdWithAssociatedCa"
    | "findWithAssociatedCa"
    | "findByNameAndProjectIdWithAssociatedCa"
    | "countInternalCasByOrgId"
    | "countCasByOrgId"
  >;
  externalCertificateAuthorityDAL: Pick<
    TExternalCertificateAuthorityDALFactory,
    "create" | "update" | "findOne" | "findExternalCaConfigurationForUpdate"
  >;
  internalCertificateAuthorityService: TInternalCertificateAuthorityServiceFactory;
  projectDAL: Pick<TProjectDALFactory, "findById">;
  telemetryService: Pick<TTelemetryServiceFactory, "sendPostHogEvents">;
  projectPermissionService: TProjectPermissionService;
  pkiResourcePermissionService?: TPkiResourcePermissionService;
  pkiResourceAccessService?: Pick<TPkiResourceAccessService, "grantCreatorFullAccess" | "deleteAllResourceGrants">;
  certificateDAL: Pick<
    TCertificateDALFactory,
    | "create"
    | "findById"
    | "findByIdForUpdate"
    | "findCertificatesMatchingSyncFilters"
    | "findOne"
    | "findOneLiveFirst"
    | "primaryNode"
    | "transaction"
    | "updateById"
  >;
  certificateBodyDAL: Pick<TCertificateBodyDALFactory, "create" | "findOne">;
  certificateSecretDAL: Pick<TCertificateSecretDALFactory, "create">;
  kmsDataKeyService: TKmsDataKeyService;
  instanceConfigService: TInstanceConfigService;
  kmsKeyService: TKmsKeyService;
  pkiSubscriberDAL: Pick<TPkiSubscriberDALFactory, "findById">;
  certificateSyncDAL: TRenewedCertificateSyncDAL & Pick<TCertificateSyncDALFactory, "primaryNode">;
  pkiSyncDAL: Pick<TPkiSyncDALFactory, "find" | "primaryNode">;
  pkiSyncQueue: Pick<TPkiSyncQueueFactory, "queuePkiSyncSyncCertificatesById" | "queuePkiSyncLinkMatchingCertificates">;
  pkiApplicationProfileDAL: NonNullable<TAsyncIssuedCertificateSettingsDeps["pkiApplicationProfileDAL"]>;
  apiEnrollmentConfigDAL: NonNullable<TAsyncIssuedCertificateSettingsDeps["apiEnrollmentConfigDAL"]>;
  certificateProfileDAL: Pick<TCertificateProfileDALFactory, "findByCaId" | "findById" | "findByIdWithConfigs">;
  pkiApplicationDAL: Pick<TPkiApplicationDALFactory, "findById">;
  certificateRequestDAL: Pick<
    TCertificateRequestDALFactory,
    | "findById"
    | "findByIdForUpdate"
    | "updateById"
    | "updateMetadataIfPending"
    | "hasPendingValidationRequestsForCa"
    | "transitionFromPending"
    | "attachCertificate"
    | "attachCertificateIfUnlinked"
    | "setPendingMessage"
  >;
  resourceMetadataDAL: Pick<TResourceMetadataDALFactory, "find" | "insertMany">;
  gatewayConnectionService: Pick<
    TGatewayConnectionService,
    "getPlatformConnectionDetailsByGatewayId" | "withProxy" | "agent"
  >;
  gatewayRoutingService: Pick<TGatewayRoutingService, "resolveEffectiveGatewayId">;
  gatewayReadService: Pick<TGatewayReadService, "getGatewayById">;
  keyStore: Pick<TKeyStoreFactory, "acquireLock">;
  queueService: Pick<TQueueServiceFactory, "queue">;
  licenseService: TLicenseService;
  usageMeteringService: TUsageMeteringService;
  caKeySourceService: Pick<TCaKeySourceServiceFactory, "assertCanUse" | "describeKey" | "prepareKeyReleases">;
  certificateAuthoritySecretDAL: Pick<TCertificateAuthoritySecretDALFactory, "find" | "findOne" | "primaryNode">;
  pkiAlertV2Queue?: Pick<TPkiAlertV2QueueServiceFactory, "queueCertificateEvent">;
  certificateAlertEventEmitter: Pick<TCertificateAlertEventEmitter, "notify">;
  auditLogService: Pick<TAuditLogServiceFactory, "createCollapsedAuditLog" | "createAuditLog">;
  approvalRequestDAL: TRecordCertificateRequestFailureDeps["approvalRequestDAL"];
  approvalPolicyDAL: TRecordCertificateRequestFailureDeps["approvalPolicyDAL"];
  approvalPolicyService: TRecordCertificateRequestFailureDeps["approvalPolicyService"];
  oidcIssuerService: Pick<TOidcIssuerServiceFactory, "signToken">;
};

export type TCertificateAuthorityServiceFactory = ReturnType<typeof certificateAuthorityServiceFactory>;

export const certificateAuthorityServiceFactory = ({
  alertLifecycleService,
  certificateAuthorityDAL,
  projectDAL,
  telemetryService,
  projectPermissionService,
  pkiResourcePermissionService,
  pkiResourceAccessService,
  internalCertificateAuthorityService,
  appConnectionDAL,
  appConnectionService,
  externalCertificateAuthorityDAL,
  certificateDAL,
  certificateBodyDAL,
  certificateSecretDAL,
  kmsDataKeyService,
  instanceConfigService,
  kmsKeyService,
  pkiSubscriberDAL,
  certificateSyncDAL,
  pkiSyncDAL,
  pkiSyncQueue,
  certificateProfileDAL,
  certificateRequestDAL,
  pkiApplicationDAL,
  resourceMetadataDAL,
  gatewayConnectionService,
  gatewayRoutingService,
  gatewayReadService,
  keyStore,
  queueService,
  licenseService,
  usageMeteringService,
  caKeySourceService,
  certificateAuthoritySecretDAL,
  pkiAlertV2Queue,
  certificateAlertEventEmitter,
  auditLogService,
  approvalRequestDAL,
  approvalPolicyDAL,
  approvalPolicyService,
  oidcIssuerService,
  pkiApplicationProfileDAL,
  apiEnrollmentConfigDAL
}: TCertificateAuthorityServiceFactoryDep) => {
  const acmeFns = AcmeCertificateAuthorityFns({
    appConnectionDAL,
    appConnectionService,
    certificateAuthorityDAL,
    externalCertificateAuthorityDAL,
    certificateDAL,
    certificateBodyDAL,
    certificateSecretDAL,
    kmsDataKeyService,
    instanceConfigService,
    kmsKeyService,
    pkiSubscriberDAL,
    pkiSyncDAL,
    pkiSyncQueue,
    certificateProfileDAL,
    gatewayConnectionService,
    gatewayRoutingService,
    keyStore,
    oidcIssuerService
  });

  const azureAdCsFns = AzureAdCsCertificateAuthorityFns({
    appConnectionDAL,
    appConnectionService,
    certificateAuthorityDAL,
    externalCertificateAuthorityDAL,
    certificateDAL,
    certificateBodyDAL,
    certificateSecretDAL,
    kmsDataKeyService,
    kmsKeyService,
    pkiSubscriberDAL,
    pkiSyncDAL,
    pkiSyncQueue,
    certificateProfileDAL
  });

  const adcsFns = ADCSCertificateAuthorityFns({
    appConnectionDAL,
    appConnectionService,
    certificateAuthorityDAL,
    externalCertificateAuthorityDAL,
    certificateDAL,
    certificateBodyDAL,
    certificateSecretDAL,
    kmsDataKeyService,
    kmsKeyService,
    certificateProfileDAL,
    gatewayConnectionService,
    gatewayRoutingService,
    gatewayReadService
  });

  const venafiTppFns = VenafiTppCertificateAuthorityFns({
    appConnectionDAL,
    appConnectionService,
    certificateAuthorityDAL,
    externalCertificateAuthorityDAL,
    certificateDAL,
    certificateBodyDAL,
    certificateSecretDAL,
    kmsDataKeyService,
    kmsKeyService,
    certificateProfileDAL,
    gatewayConnectionService,
    gatewayRoutingService
  });

  const awsPcaFns = AwsPcaCertificateAuthorityFns({
    appConnectionDAL,
    appConnectionService,
    certificateAuthorityDAL,
    externalCertificateAuthorityDAL,
    certificateDAL,
    certificateBodyDAL,
    certificateSecretDAL,
    kmsDataKeyService,
    instanceConfigService,
    kmsKeyService,
    certificateProfileDAL
  });

  const gcpCasFns = GcpCasCertificateAuthorityFns({
    appConnectionDAL,
    appConnectionService,
    certificateAuthorityDAL,
    externalCertificateAuthorityDAL,
    certificateDAL,
    certificateBodyDAL,
    certificateSecretDAL,
    kmsDataKeyService,
    instanceConfigService,
    kmsKeyService,
    oidcIssuerService
  });

  const digicertFns = DigiCertCertificateAuthorityFns({
    appConnectionDAL,
    appConnectionService,
    certificateAuthorityDAL,
    externalCertificateAuthorityDAL,
    certificateDAL,
    certificateBodyDAL,
    certificateSecretDAL,
    certificateSyncDAL,
    pkiSyncDAL,
    resourceMetadataDAL,
    keyStore,
    kmsDataKeyService,
    kmsKeyService,
    instanceConfigService,
    oidcIssuerService,
    gatewayConnectionService,
    gatewayRoutingService
  });
  const godaddyFns = GoDaddyCertificateAuthorityFns({
    appConnectionDAL,
    appConnectionService,
    certificateAuthorityDAL,
    externalCertificateAuthorityDAL,
    certificateDAL,
    certificateBodyDAL,
    certificateSecretDAL,
    kmsDataKeyService,
    kmsKeyService
  });
  const zerosslFns = ZeroSslCertificateAuthorityFns({
    appConnectionDAL,
    appConnectionService,
    certificateAuthorityDAL,
    externalCertificateAuthorityDAL,
    certificateDAL,
    certificateBodyDAL,
    certificateSecretDAL,
    kmsDataKeyService,
    kmsKeyService,
    instanceConfigService,
    oidcIssuerService,
    gatewayConnectionService,
    gatewayRoutingService,
    keyStore,
    queueService
  });
  const awsAcmPublicCaFns = AwsAcmPublicCaCertificateAuthorityFns({
    appConnectionDAL,
    appConnectionService,
    certificateAuthorityDAL,
    externalCertificateAuthorityDAL,
    certificateDAL,
    certificateBodyDAL,
    certificateSecretDAL,
    kmsDataKeyService,
    instanceConfigService,
    kmsKeyService,
    certificateProfileDAL
  });

  const $assertCaAccess = ({
    actor,
    ca,
    action,
    legacyAction
  }: {
    actor: TActorContext;
    ca: { id: string; projectId: string; name: string };
    action: PkiResourcePermissionActions;
    legacyAction: ProjectPermissionCertificateAuthorityActions;
  }) =>
    assertPkiResourceAccess({
      pkiResourcePermissionService,
      projectPermissionService,
      actor,
      projectId: ca.projectId,
      resourceType: ResourceType.CertificateAuthority,
      resourceId: ca.id,
      action,
      legacyFallback: (permission) =>
        permission.assert({
          action: legacyAction,
          subject: ProjectPermissionSub.CertificateAuthorities,
          fields: { name: ca.name }
        })
    });

  const $grantExternalCaCreatorAccess = async <T extends { id: string }>(
    created: T,
    projectId: string,
    actor: TActorContext
  ): Promise<T> => {
    if (pkiResourceAccessService) {
      await certificateAuthorityDAL.transaction(async (tx) => {
        await pkiResourceAccessService.grantCreatorFullAccess(
          {
            orgId: actor.org.id,
            projectId,
            resourceType: ResourceType.CertificateAuthority,
            resourceId: created.id,
            actor
          },
          tx
        );
      });
    }
    return created;
  };

  const createCertificateAuthority = async (
    { type, projectId, name, configuration, status, hasDeleteProtection }: TCreateCertificateAuthorityDTO,
    actor: TActorContext
  ) => {
    const permission = await projectPermissionService.getProjectPermission({
      actor,
      projectId,
      type: ProjectType.CertificateManager
    });

    permission.assert({
      action: ProjectPermissionCertificateAuthorityActions.Create,
      subject: ProjectPermissionSub.CertificateAuthorities,
      fields: { name }
    });

    const plan = await licenseService.getPlan(actor.org.id);

    if (!plan.allows(PlanProduct.CertManager)) {
      throw new BadRequestError({
        message: "Certificate Manager is not available on your current plan. Please upgrade to continue."
      });
    }

    if (type !== CaType.INTERNAL && type !== CaType.ACME && !plan.has(PlanFeature.PkiEnterpriseCaIntegrations)) {
      throw new BadRequestError({
        message: `Failed to connect ${CERTIFICATE_AUTHORITIES_TYPE_MAP[type]} due to plan restriction. Upgrade plan to connect an external certificate authority.`
      });
    }

    // Internal CAs are gated inside internalCertificateAuthorityService.createCa, which every internal
    // creation path funnels through, so only the external types are checked here.
    if (type !== CaType.INTERNAL) {
      await assertCertificateAuthorityQuota({
        projectId,
        isInternal: false,
        deps: { projectDAL, licenseService, certificateAuthorityDAL }
      });
    }

    if (type === CaType.INTERNAL) {
      const internalConfig = configuration as TCreateInternalCertificateAuthorityDTO["configuration"];

      if (isExternalCaKeySource(internalConfig.keySource)) {
        await caKeySourceService.assertCanUse({
          keySource: internalConfig.keySource,
          actor,
          projectId,
          input: internalConfig
        });
      }

      const ca = await internalCertificateAuthorityService.createCa({
        ...internalConfig,
        isInternal: true,
        creatorActor: actor,
        projectId,
        name,
        hasDeleteProtection
      });

      if (!ca.internalCa) {
        throw new BadRequestError({
          message: `Internal certificate authority '${name}' was saved without its CA configuration. Delete it and create it again.`
        });
      }

      usageMeteringService.emit(actor.org.id, Meter.InternalCas);

      const caSecret = await certificateAuthoritySecretDAL.findOne(
        { caId: ca.id },
        certificateAuthoritySecretDAL.primaryNode()
      );

      return {
        id: ca.id,
        type,
        enableDirectIssuance: ca.enableDirectIssuance,
        hasDeleteProtection: ca.hasDeleteProtection,
        name: ca.name,
        projectId,
        status,
        configuration: { ...ca.internalCa, ...(await caKeySourceService.describeKey(caSecret)) }
      } as TCertificateAuthority;
    }

    const externalInput = { name, projectId, status, hasDeleteProtection, actor };
    let created: TCertificateAuthority;
    if (type === CaType.ACME) {
      created = await acmeFns.createCertificateAuthority({
        ...externalInput,
        configuration: configuration as TCreateAcmeCertificateAuthorityDTO["configuration"]
      });
    } else if (type === CaType.AZURE_AD_CS) {
      created = await azureAdCsFns.createCertificateAuthority({
        ...externalInput,
        configuration: configuration as TCreateAzureAdCsCertificateAuthorityDTO["configuration"]
      });
    } else if (type === CaType.ADCS) {
      created = await adcsFns.createCertificateAuthority({
        ...externalInput,
        configuration: configuration as TCreateADCSCertificateAuthorityDTO["configuration"]
      });
    } else if (type === CaType.AWS_PCA) {
      created = await awsPcaFns.createCertificateAuthority({
        ...externalInput,
        configuration: configuration as TCreateAwsPcaCertificateAuthorityDTO["configuration"]
      });
    } else if (type === CaType.GCP_CAS) {
      created = await gcpCasFns.createCertificateAuthority({
        ...externalInput,
        configuration: configuration as TCreateGcpCasCertificateAuthorityDTO["configuration"]
      });
    } else if (type === CaType.DIGICERT) {
      created = await digicertFns.createCertificateAuthority({
        ...externalInput,
        configuration: configuration as TCreateDigiCertCertificateAuthorityDTO["configuration"]
      });
    } else if (type === CaType.GODADDY) {
      created = await godaddyFns.createCertificateAuthority({
        ...externalInput,
        configuration: configuration as TCreateGoDaddyCertificateAuthorityDTO["configuration"]
      });
    } else if (type === CaType.ZEROSSL) {
      created = await zerosslFns.createCertificateAuthority({
        ...externalInput,
        configuration: configuration as TCreateZeroSslCertificateAuthorityDTO["configuration"]
      });
    } else if (type === CaType.AWS_ACM_PUBLIC_CA) {
      created = await awsAcmPublicCaFns.createCertificateAuthority({
        ...externalInput,
        configuration: configuration as TCreateAwsAcmPublicCaCertificateAuthorityDTO["configuration"]
      });
    } else if (type === CaType.VENAFI_TPP) {
      created = await venafiTppFns.createCertificateAuthority({
        ...externalInput,
        configuration: configuration as TCreateVenafiTppCertificateAuthorityDTO["configuration"]
      });
    } else {
      throw unsupportedCaTypeError(type);
    }

    return $grantExternalCaCreatorAccess(created, projectId, actor);
  };

  const findCertificateAuthorityById = async ({ id, type }: { id: string; type: CaType }, actor: TActorContext) => {
    const certificateAuthority = await certificateAuthorityDAL.findByIdWithAssociatedCa(id);
    await assertPkiResourceInActorOrg({
      projectDAL,
      projectId: certificateAuthority.projectId,
      actorOrgId: actor.org.id,
      notFoundError: () => caNotFoundError(id)
    });

    const permission = await projectPermissionService.getProjectPermission({
      actor,
      projectId: certificateAuthority.projectId,
      type: ProjectType.CertificateManager
    });

    permission.assert({
      action: ProjectPermissionCertificateAuthorityActions.Read,
      subject: ProjectPermissionSub.CertificateAuthorities,
      fields: { name: certificateAuthority.name }
    });

    if (type === CaType.INTERNAL) {
      if (!certificateAuthority.internalCa?.id) {
        throw caTypeMismatchError(id, CaType.INTERNAL);
      }

      const caSecret = await certificateAuthoritySecretDAL.findOne({ caId: id });

      return {
        id: certificateAuthority.id,
        type,
        enableDirectIssuance: certificateAuthority.enableDirectIssuance,
        hasDeleteProtection: certificateAuthority.hasDeleteProtection,
        subject: ProjectPermissionSub.CertificateAuthorities,
        name: certificateAuthority.name,
        projectId: certificateAuthority.projectId,
        configuration: { ...certificateAuthority.internalCa, ...(await caKeySourceService.describeKey(caSecret)) },
        status: certificateAuthority.status
      } as TCertificateAuthority;
    }

    if (certificateAuthority.externalCa?.type !== type) {
      throw caTypeMismatchError(id, type);
    }

    if (type === CaType.ACME) {
      return castDbEntryToAcmeCertificateAuthority(certificateAuthority);
    }

    if (type === CaType.AZURE_AD_CS) {
      return castDbEntryToAzureAdCsCertificateAuthority(certificateAuthority);
    }

    if (type === CaType.ADCS) {
      return castDbEntryToADCSCertificateAuthority(certificateAuthority);
    }

    if (type === CaType.AWS_PCA) {
      return castDbEntryToAwsPcaCertificateAuthority(certificateAuthority);
    }

    if (type === CaType.GCP_CAS) {
      return castDbEntryToGcpCasCertificateAuthority(certificateAuthority);
    }

    if (type === CaType.DIGICERT) {
      return castDbEntryToDigiCertCertificateAuthority(certificateAuthority);
    }

    if (type === CaType.GODADDY) {
      return castDbEntryToGoDaddyCertificateAuthority(certificateAuthority);
    }

    if (type === CaType.ZEROSSL) {
      return castDbEntryToZeroSslCertificateAuthority(certificateAuthority);
    }

    if (type === CaType.AWS_ACM_PUBLIC_CA) {
      return castDbEntryToAwsAcmPublicCaCertificateAuthority(certificateAuthority);
    }

    if (type === CaType.VENAFI_TPP) {
      return castDbEntryToVenafiTppCertificateAuthority(certificateAuthority);
    }

    throw unsupportedCaTypeError(type);
  };

  const findCertificateAuthorityByNameAndProjectId = async (
    { caName, type, projectId }: { caName: string; type: CaType; projectId: string },
    actor: TActorContext
  ) => {
    const certificateAuthority = await certificateAuthorityDAL.findByNameAndProjectIdWithAssociatedCa(
      caName,
      projectId
    );

    if (!certificateAuthority)
      throw new NotFoundError({
        message: `Could not find certificate authority with name "${caName}" in project "${projectId}"`
      });

    const permission = await projectPermissionService.getProjectPermission({
      actor,
      projectId: certificateAuthority.projectId,
      type: ProjectType.CertificateManager
    });

    permission.assert({
      action: ProjectPermissionCertificateAuthorityActions.Read,
      subject: ProjectPermissionSub.CertificateAuthorities,
      fields: { name: caName }
    });

    if (type === CaType.INTERNAL) {
      if (!certificateAuthority.internalCa?.id) {
        throw new NotFoundError({
          message: `Internal certificate authority with name "${caName}" in project "${projectId}" not found`
        });
      }

      return {
        id: certificateAuthority.id,
        type,
        enableDirectIssuance: certificateAuthority.enableDirectIssuance,
        hasDeleteProtection: certificateAuthority.hasDeleteProtection,
        name: certificateAuthority.name,
        projectId: certificateAuthority.projectId,
        configuration: certificateAuthority.internalCa,
        status: certificateAuthority.status
      } as TCertificateAuthority;
    }

    if (certificateAuthority.externalCa?.type !== type) {
      throw new NotFoundError({
        message: `Could not find external certificate authority with name "${caName}" in project "${projectId}" and type "${type}"`
      });
    }

    if (type === CaType.ACME) {
      return castDbEntryToAcmeCertificateAuthority(certificateAuthority);
    }

    if (type === CaType.AZURE_AD_CS) {
      return castDbEntryToAzureAdCsCertificateAuthority(certificateAuthority);
    }

    if (type === CaType.ADCS) {
      return castDbEntryToADCSCertificateAuthority(certificateAuthority);
    }

    if (type === CaType.AWS_PCA) {
      return castDbEntryToAwsPcaCertificateAuthority(certificateAuthority);
    }

    if (type === CaType.GCP_CAS) {
      return castDbEntryToGcpCasCertificateAuthority(certificateAuthority);
    }

    if (type === CaType.DIGICERT) {
      return castDbEntryToDigiCertCertificateAuthority(certificateAuthority);
    }

    if (type === CaType.GODADDY) {
      return castDbEntryToGoDaddyCertificateAuthority(certificateAuthority);
    }

    if (type === CaType.ZEROSSL) {
      return castDbEntryToZeroSslCertificateAuthority(certificateAuthority);
    }

    if (type === CaType.AWS_ACM_PUBLIC_CA) {
      return castDbEntryToAwsAcmPublicCaCertificateAuthority(certificateAuthority);
    }

    if (type === CaType.VENAFI_TPP) {
      return castDbEntryToVenafiTppCertificateAuthority(certificateAuthority);
    }

    throw new BadRequestError({ message: "Invalid certificate authority type" });
  };

  const getCertificateAuthorityQuota = async ({ projectId }: { projectId: string }, actor: TActorContext) => {
    const permission = await projectPermissionService.getProjectPermission({
      actor,
      projectId,
      type: ProjectType.CertificateManager
    });

    permission.assert({
      action: ProjectPermissionCertificateAuthorityActions.Read,
      subject: ProjectPermissionSub.CertificateAuthorities
    });

    const project = await projectDAL.findById(projectId);
    if (!project) throw new NotFoundError({ message: `Project with ID '${projectId}' not found` });

    const plan = await licenseService.getPlan(project.orgId);
    const countOrgId = isInstanceWidePkiQuota(licenseService) ? null : project.orgId;
    const [totalUsed, internalUsed] = await Promise.all([
      certificateAuthorityDAL.countCasByOrgId(countOrgId),
      certificateAuthorityDAL.countInternalCasByOrgId(countOrgId)
    ]);

    return {
      certificateAuthorities: { used: totalUsed, limit: plan.limit(PlanLimit.CertificateAuthorities) },
      internalCertificateAuthorities: {
        used: internalUsed,
        limit: plan.limit(PlanLimit.InternalCertificateAuthorities)
      }
    };
  };

  const listCertificateAuthoritiesByProjectId = async (
    { projectId, type, editableOnly }: { projectId: string; type: CaType; editableOnly?: boolean },
    actor: TActorContext
  ) => {
    const permission = await projectPermissionService.getProjectPermission({
      actor,
      projectId,
      type: ProjectType.CertificateManager
    });

    permission.assert({
      action: ProjectPermissionCertificateAuthorityActions.Read,
      subject: ProjectPermissionSub.CertificateAuthorities
    });

    const editableIds =
      editableOnly && pkiResourcePermissionService
        ? await pkiResourcePermissionService.getEditableResourceIds({
            actor,
            projectId,
            resourceType: ResourceType.CertificateAuthority
          })
        : null;

    const filterEditable = <T extends { id: string }>(items: T[]): T[] =>
      editableIds ? items.filter((item) => editableIds.has(item.id)) : items;

    const permissionFilters = getProcessedPermissionRules(
      permission.toAbility(),
      ProjectPermissionCertificateAuthorityActions.Read,
      ProjectPermissionSub.CertificateAuthorities
    );

    if (type === CaType.INTERNAL) {
      const cas = await certificateAuthorityDAL.findWithAssociatedCa(
        {
          [`${TableName.CertificateAuthority}.projectId` as "projectId"]: projectId,
          $notNull: [`${TableName.InternalCertificateAuthority}.id` as "id"]
        },
        {},
        permissionFilters
      );

      const caSecrets = cas.length
        ? await certificateAuthoritySecretDAL.find({ $in: { caId: cas.map((ca) => ca.id) } })
        : [];
      const secretByCaId = new Map(caSecrets.map((caSecret) => [caSecret.caId, caSecret]));

      return filterEditable(
        cas
          .filter((ca): ca is typeof ca & { internalCa: NonNullable<typeof ca.internalCa> } => Boolean(ca.internalCa))
          .map((ca) => {
            const caSecret = secretByCaId.get(ca.id);
            return {
              id: ca.id,
              type,
              enableDirectIssuance: ca.enableDirectIssuance,
              hasDeleteProtection: ca.hasDeleteProtection,
              name: ca.name,
              projectId: ca.projectId,
              configuration: {
                ...ca.internalCa,
                keySource: caSecret?.keySource,
                externalKeyId: caSecret?.externalKeyId ?? undefined,
                postQuantumExternalKeyId: caSecret?.postQuantumExternalKeyId ?? undefined
              },
              status: ca.status
            };
          })
      ) as TCertificateAuthority[];
    }

    if (type === CaType.ACME) {
      return filterEditable(await acmeFns.listCertificateAuthorities({ projectId, permissionFilters }));
    }

    if (type === CaType.AZURE_AD_CS) {
      return filterEditable(await azureAdCsFns.listCertificateAuthorities({ projectId, permissionFilters }));
    }

    if (type === CaType.ADCS) {
      return filterEditable(await adcsFns.listCertificateAuthorities({ projectId, permissionFilters }));
    }

    if (type === CaType.AWS_PCA) {
      return filterEditable(await awsPcaFns.listCertificateAuthorities({ projectId, permissionFilters }));
    }

    if (type === CaType.GCP_CAS) {
      return filterEditable(await gcpCasFns.listCertificateAuthorities({ projectId, permissionFilters }));
    }

    if (type === CaType.DIGICERT) {
      return filterEditable(await digicertFns.listCertificateAuthorities({ projectId, permissionFilters }));
    }

    if (type === CaType.GODADDY) {
      return filterEditable(await godaddyFns.listCertificateAuthorities({ projectId, permissionFilters }));
    }

    if (type === CaType.ZEROSSL) {
      return filterEditable(await zerosslFns.listCertificateAuthorities({ projectId, permissionFilters }));
    }

    if (type === CaType.AWS_ACM_PUBLIC_CA) {
      return filterEditable(await awsAcmPublicCaFns.listCertificateAuthorities({ projectId, permissionFilters }));
    }

    if (type === CaType.VENAFI_TPP) {
      return filterEditable(await venafiTppFns.listCertificateAuthorities({ projectId, permissionFilters }));
    }

    throw unsupportedCaTypeError(type);
  };

  const assertZeroSslConnectionSwitchAllowed = async (
    certificateAuthority: { id: string; externalCa?: { type?: string; appConnectionId?: string | null } | null },
    appConnectionId?: string
  ) => {
    if (certificateAuthority.externalCa?.type !== CaType.ZEROSSL) return;
    const currentConnectionId = certificateAuthority.externalCa.appConnectionId;
    if (
      !appConnectionId ||
      !currentConnectionId ||
      appConnectionId.toLowerCase() === currentConnectionId.toLowerCase()
    ) {
      return;
    }
    if (await certificateRequestDAL.hasPendingValidationRequestsForCa(certificateAuthority.id)) {
      throw new BadRequestError({
        message:
          "This certificate authority has ZeroSSL orders waiting for validation, and only its current ZeroSSL connection can complete them. Wait for those orders to finish or cancel them, then switch the connection."
      });
    }
  };

  const updateCertificateAuthority = async (
    { id, type, configuration, status, name, hasDeleteProtection }: TUpdateCertificateAuthorityDTO,
    actor: TActorContext
  ) => {
    const certificateAuthority = await certificateAuthorityDAL.findByIdWithAssociatedCa(
      id,
      certificateAuthorityDAL.primaryNode()
    );
    await assertPkiResourceInActorOrg({
      projectDAL,
      projectId: certificateAuthority.projectId,
      actorOrgId: actor.org.id,
      notFoundError: () => caNotFoundError(id)
    });

    await $assertCaAccess({
      actor,
      ca: certificateAuthority,
      action: PkiResourcePermissionActions.Edit,
      legacyAction: ProjectPermissionCertificateAuthorityActions.Edit
    });
    if (typeof hasDeleteProtection === "boolean" && hasDeleteProtection !== certificateAuthority.hasDeleteProtection) {
      await $assertCaAccess({
        actor,
        ca: certificateAuthority,
        action: PkiResourcePermissionActions.ManageDeleteProtection,
        legacyAction: ProjectPermissionCertificateAuthorityActions.Edit
      });
    }

    if (type === CaType.INTERNAL) {
      if (!certificateAuthority.internalCa?.id) {
        throw caTypeMismatchError(id, CaType.INTERNAL);
      }

      const internalConfig = configuration as
        | {
            crlDistributionPointUrls?: string[];
            disableManagedCrlDistributionPointUrl?: boolean;
            isOcspEnabled?: boolean;
            crlValidityDays?: number;
          }
        | undefined;

      const updatedCa = await internalCertificateAuthorityService.updateCaById({
        isInternal: true,
        caId: certificateAuthority.id,
        status,
        name,
        hasDeleteProtection,
        crlDistributionPointUrls: internalConfig?.crlDistributionPointUrls,
        disableManagedCrlDistributionPointUrl: internalConfig?.disableManagedCrlDistributionPointUrl,
        isOcspEnabled: internalConfig?.isOcspEnabled,
        crlValidityDays: internalConfig?.crlValidityDays
      });

      if (!updatedCa.internalCa) {
        throw new BadRequestError({
          message:
            "This internal certificate authority has no CA configuration, so it cannot be updated. Delete it and create it again."
        });
      }

      return {
        ...({
          id: updatedCa.id,
          type,
          enableDirectIssuance: updatedCa.enableDirectIssuance,
          hasDeleteProtection: updatedCa.hasDeleteProtection,
          name: updatedCa.name,
          projectId: updatedCa.projectId,
          configuration: updatedCa.internalCa,
          status: updatedCa.status
        } as TCertificateAuthority),
        crlWarning: updatedCa.crlWarning
      };
    }

    if (certificateAuthority.externalCa?.type !== type) {
      throw caTypeMismatchError(id, type);
    }

    if (type === CaType.ACME) {
      return acmeFns.updateCertificateAuthority({
        id: certificateAuthority.id,
        configuration: configuration as TUpdateAcmeCertificateAuthorityDTO["configuration"],
        actor,
        status,
        name,
        hasDeleteProtection
      });
    }

    if (type === CaType.AZURE_AD_CS) {
      return azureAdCsFns.updateCertificateAuthority({
        id: certificateAuthority.id,
        configuration: configuration as TUpdateAzureAdCsCertificateAuthorityDTO["configuration"],
        actor,
        status,
        name,
        hasDeleteProtection
      });
    }

    if (type === CaType.ADCS) {
      return adcsFns.updateCertificateAuthority({
        id: certificateAuthority.id,
        configuration: configuration as TUpdateADCSCertificateAuthorityDTO["configuration"],
        actor,
        status,
        name,
        hasDeleteProtection
      });
    }

    if (type === CaType.AWS_PCA) {
      return awsPcaFns.updateCertificateAuthority({
        id: certificateAuthority.id,
        configuration: configuration as TUpdateAwsPcaCertificateAuthorityDTO["configuration"],
        actor,
        status,
        name,
        hasDeleteProtection
      });
    }

    if (type === CaType.GCP_CAS) {
      return gcpCasFns.updateCertificateAuthority({
        id: certificateAuthority.id,
        configuration: configuration as TUpdateGcpCasCertificateAuthorityDTO["configuration"],
        actor,
        status,
        name,
        hasDeleteProtection
      });
    }

    if (type === CaType.DIGICERT) {
      return digicertFns.updateCertificateAuthority({
        id: certificateAuthority.id,
        configuration: configuration as TUpdateDigiCertCertificateAuthorityDTO["configuration"],
        actor,
        status,
        name,
        hasDeleteProtection
      });
    }

    if (type === CaType.GODADDY) {
      return godaddyFns.updateCertificateAuthority({
        id: certificateAuthority.id,
        configuration: configuration as TUpdateGoDaddyCertificateAuthorityDTO["configuration"],
        actor,
        status,
        name,
        hasDeleteProtection
      });
    }

    if (type === CaType.ZEROSSL) {
      await assertZeroSslConnectionSwitchAllowed(
        certificateAuthority,
        (configuration as TUpdateZeroSslCertificateAuthorityDTO["configuration"] | undefined)?.appConnectionId
      );
      return zerosslFns.updateCertificateAuthority({
        id: certificateAuthority.id,
        configuration: configuration as TUpdateZeroSslCertificateAuthorityDTO["configuration"],
        actor,
        status,
        name,
        hasDeleteProtection
      });
    }

    if (type === CaType.AWS_ACM_PUBLIC_CA) {
      return awsAcmPublicCaFns.updateCertificateAuthority({
        id: certificateAuthority.id,
        configuration: configuration as TUpdateAwsAcmPublicCaCertificateAuthorityDTO["configuration"],
        actor,
        status,
        name,
        hasDeleteProtection
      });
    }

    if (type === CaType.VENAFI_TPP) {
      return venafiTppFns.updateCertificateAuthority({
        id: certificateAuthority.id,
        configuration: configuration as TUpdateVenafiTppCertificateAuthorityDTO["configuration"],
        actor,
        status,
        name,
        hasDeleteProtection
      });
    }

    throw unsupportedCaTypeError(type);
  };

  const deleteCertificateAuthority = async ({ id, type }: { id: string; type: CaType }, actor: TActorContext) => {
    const certificateAuthority = await certificateAuthorityDAL.findByIdWithAssociatedCa(
      id,
      certificateAuthorityDAL.primaryNode()
    );
    await assertPkiResourceInActorOrg({
      projectDAL,
      projectId: certificateAuthority.projectId,
      actorOrgId: actor.org.id,
      notFoundError: () => caNotFoundError(id)
    });

    await $assertCaAccess({
      actor,
      ca: certificateAuthority,
      action: PkiResourcePermissionActions.Delete,
      legacyAction: ProjectPermissionCertificateAuthorityActions.Delete
    });

    if (!certificateAuthority.internalCa?.id && type === CaType.INTERNAL) {
      throw new BadRequestError({
        message: "Internal certificate authority cannot be deleted"
      });
    }

    if (certificateAuthority.externalCa?.id && certificateAuthority.externalCa.type !== type) {
      throw new BadRequestError({
        message: "External certificate authority cannot be deleted"
      });
    }

    assertCaNotDeleteProtected(certificateAuthority);
    await assertNoCertificateProfilesUsingCa(certificateProfileDAL, certificateAuthority.id, certificateAuthority.name);

    const keyDetails = await deleteCaAndReleaseExternalKey({
      caId: certificateAuthority.id,
      caName: certificateAuthority.name,
      projectId: certificateAuthority.projectId,
      orgId: actor.org.id,
      certificateAuthorityDAL,
      certificateAuthoritySecretDAL,
      caKeySourceService,
      alertLifecycleService,
      pkiResourceAccessService
    });

    if (type === CaType.INTERNAL) {
      usageMeteringService.emit(actor.org.id, Meter.InternalCas);
      return {
        id: certificateAuthority.id,
        type,
        enableDirectIssuance: certificateAuthority.enableDirectIssuance,
        hasDeleteProtection: certificateAuthority.hasDeleteProtection,
        name: certificateAuthority.name,
        projectId: certificateAuthority.projectId,
        configuration: { ...certificateAuthority.internalCa, ...keyDetails },
        status: certificateAuthority.status
      } as TCertificateAuthority;
    }

    if (type === CaType.ACME) {
      return castDbEntryToAcmeCertificateAuthority(certificateAuthority);
    }

    if (type === CaType.AZURE_AD_CS) {
      return castDbEntryToAzureAdCsCertificateAuthority(certificateAuthority);
    }

    if (type === CaType.ADCS) {
      return castDbEntryToADCSCertificateAuthority(certificateAuthority);
    }

    if (type === CaType.AWS_PCA) {
      return castDbEntryToAwsPcaCertificateAuthority(certificateAuthority);
    }

    if (type === CaType.GCP_CAS) {
      return castDbEntryToGcpCasCertificateAuthority(certificateAuthority);
    }

    if (type === CaType.DIGICERT) {
      return castDbEntryToDigiCertCertificateAuthority(certificateAuthority);
    }

    if (type === CaType.GODADDY) {
      return castDbEntryToGoDaddyCertificateAuthority(certificateAuthority);
    }

    if (type === CaType.ZEROSSL) {
      return castDbEntryToZeroSslCertificateAuthority(certificateAuthority);
    }

    if (type === CaType.AWS_ACM_PUBLIC_CA) {
      return castDbEntryToAwsAcmPublicCaCertificateAuthority(certificateAuthority);
    }

    if (type === CaType.VENAFI_TPP) {
      return castDbEntryToVenafiTppCertificateAuthority(certificateAuthority);
    }

    throw unsupportedCaTypeError(type);
  };

  const deprecatedUpdateCertificateAuthority = async (
    { caName, type, configuration, status, name, projectId }: TDeprecatedUpdateCertificateAuthorityDTO,
    actor: TActorContext
  ) => {
    const certificateAuthority = await certificateAuthorityDAL.findByNameAndProjectIdWithAssociatedCa(
      caName,
      projectId
    );

    if (!certificateAuthority)
      throw new NotFoundError({
        message: `Could not find certificate authority with name "${caName}" in project "${projectId}"`
      });

    await $assertCaAccess({
      actor,
      ca: certificateAuthority,
      action: PkiResourcePermissionActions.Edit,
      legacyAction: ProjectPermissionCertificateAuthorityActions.Edit
    });

    if (type === CaType.INTERNAL) {
      if (!certificateAuthority.internalCa?.id) {
        throw new NotFoundError({
          message: `Internal certificate authority with name "${caName}" in project "${projectId}" not found`
        });
      }

      const updatedCa = await internalCertificateAuthorityService.updateCaById({
        isInternal: true,
        caId: certificateAuthority.id,
        status,
        name
      });

      if (!updatedCa.internalCa) {
        throw new BadRequestError({
          message: "Failed to update internal certificate authority"
        });
      }

      return {
        id: updatedCa.id,
        type,
        enableDirectIssuance: updatedCa.enableDirectIssuance,
        hasDeleteProtection: updatedCa.hasDeleteProtection,
        name: updatedCa.name,
        projectId: updatedCa.projectId,
        configuration: updatedCa.internalCa,
        status: updatedCa.status
      } as TCertificateAuthority;
    }

    if (type === CaType.ACME) {
      return acmeFns.updateCertificateAuthority({
        id: certificateAuthority.id,
        configuration: configuration as TUpdateAcmeCertificateAuthorityDTO["configuration"],
        actor,
        status,
        name
      });
    }

    if (type === CaType.AZURE_AD_CS) {
      return azureAdCsFns.updateCertificateAuthority({
        id: certificateAuthority.id,
        configuration: configuration as TUpdateAzureAdCsCertificateAuthorityDTO["configuration"],
        actor,
        status,
        name
      });
    }

    if (type === CaType.ADCS) {
      return adcsFns.updateCertificateAuthority({
        id: certificateAuthority.id,
        configuration: configuration as TUpdateADCSCertificateAuthorityDTO["configuration"],
        actor,
        status,
        name
      });
    }

    if (type === CaType.AWS_PCA) {
      return awsPcaFns.updateCertificateAuthority({
        id: certificateAuthority.id,
        configuration: configuration as TUpdateAwsPcaCertificateAuthorityDTO["configuration"],
        actor,
        status,
        name
      });
    }

    if (type === CaType.GCP_CAS) {
      return gcpCasFns.updateCertificateAuthority({
        id: certificateAuthority.id,
        configuration: configuration as TUpdateGcpCasCertificateAuthorityDTO["configuration"],
        actor,
        status,
        name
      });
    }

    if (type === CaType.DIGICERT) {
      return digicertFns.updateCertificateAuthority({
        id: certificateAuthority.id,
        configuration: configuration as TUpdateDigiCertCertificateAuthorityDTO["configuration"],
        actor,
        status,
        name
      });
    }

    if (type === CaType.GODADDY) {
      return godaddyFns.updateCertificateAuthority({
        id: certificateAuthority.id,
        configuration: configuration as TUpdateGoDaddyCertificateAuthorityDTO["configuration"],
        actor,
        status,
        name
      });
    }

    if (type === CaType.ZEROSSL) {
      await assertZeroSslConnectionSwitchAllowed(
        certificateAuthority,
        (configuration as TUpdateZeroSslCertificateAuthorityDTO["configuration"] | undefined)?.appConnectionId
      );
      return zerosslFns.updateCertificateAuthority({
        id: certificateAuthority.id,
        configuration: configuration as TUpdateZeroSslCertificateAuthorityDTO["configuration"],
        actor,
        status,
        name
      });
    }

    if (type === CaType.AWS_ACM_PUBLIC_CA) {
      return awsAcmPublicCaFns.updateCertificateAuthority({
        id: certificateAuthority.id,
        configuration: configuration as TUpdateAwsAcmPublicCaCertificateAuthorityDTO["configuration"],
        actor,
        status,
        name
      });
    }

    if (type === CaType.VENAFI_TPP) {
      return venafiTppFns.updateCertificateAuthority({
        id: certificateAuthority.id,
        configuration: configuration as TUpdateVenafiTppCertificateAuthorityDTO["configuration"],
        actor,
        status,
        name
      });
    }

    throw new BadRequestError({ message: "Invalid certificate authority type" });
  };

  const deprecatedDeleteCertificateAuthority = async (
    { caName, type, projectId }: { caName: string; type: CaType; projectId: string },
    actor: TActorContext
  ) => {
    const certificateAuthority = await certificateAuthorityDAL.findByNameAndProjectIdWithAssociatedCa(
      caName,
      projectId,
      certificateAuthorityDAL.primaryNode()
    );

    if (!certificateAuthority)
      throw new NotFoundError({
        message: `Could not find certificate authority with name "${caName}" in project "${projectId}"`
      });

    await $assertCaAccess({
      actor,
      ca: certificateAuthority,
      action: PkiResourcePermissionActions.Delete,
      legacyAction: ProjectPermissionCertificateAuthorityActions.Delete
    });

    if (!certificateAuthority.internalCa?.id && type === CaType.INTERNAL) {
      throw new BadRequestError({
        message: "Internal certificate authority cannot be deleted"
      });
    }

    if (certificateAuthority.externalCa?.id && certificateAuthority.externalCa.type !== type) {
      throw new BadRequestError({
        message: "External certificate authority cannot be deleted"
      });
    }

    assertCaNotDeleteProtected(certificateAuthority);
    await assertNoCertificateProfilesUsingCa(certificateProfileDAL, certificateAuthority.id, certificateAuthority.name);

    const keyDetails = await deleteCaAndReleaseExternalKey({
      caId: certificateAuthority.id,
      caName: certificateAuthority.name,
      projectId: certificateAuthority.projectId,
      orgId: actor.org.id,
      certificateAuthorityDAL,
      certificateAuthoritySecretDAL,
      caKeySourceService,
      alertLifecycleService,
      pkiResourceAccessService
    });

    if (type === CaType.INTERNAL) {
      usageMeteringService.emit(actor.org.id, Meter.InternalCas);
      return {
        id: certificateAuthority.id,
        type,
        enableDirectIssuance: certificateAuthority.enableDirectIssuance,
        hasDeleteProtection: certificateAuthority.hasDeleteProtection,
        name: certificateAuthority.name,
        projectId: certificateAuthority.projectId,
        configuration: { ...certificateAuthority.internalCa, ...keyDetails },
        status: certificateAuthority.status
      } as TCertificateAuthority;
    }

    if (type === CaType.ACME) {
      return castDbEntryToAcmeCertificateAuthority(certificateAuthority);
    }

    if (type === CaType.AZURE_AD_CS) {
      return castDbEntryToAzureAdCsCertificateAuthority(certificateAuthority);
    }

    if (type === CaType.ADCS) {
      return castDbEntryToADCSCertificateAuthority(certificateAuthority);
    }

    if (type === CaType.AWS_PCA) {
      return castDbEntryToAwsPcaCertificateAuthority(certificateAuthority);
    }

    if (type === CaType.GCP_CAS) {
      return castDbEntryToGcpCasCertificateAuthority(certificateAuthority);
    }

    if (type === CaType.DIGICERT) {
      return castDbEntryToDigiCertCertificateAuthority(certificateAuthority);
    }

    if (type === CaType.GODADDY) {
      return castDbEntryToGoDaddyCertificateAuthority(certificateAuthority);
    }

    if (type === CaType.ZEROSSL) {
      return castDbEntryToZeroSslCertificateAuthority(certificateAuthority);
    }

    if (type === CaType.AWS_ACM_PUBLIC_CA) {
      return castDbEntryToAwsAcmPublicCaCertificateAuthority(certificateAuthority);
    }

    if (type === CaType.VENAFI_TPP) {
      return castDbEntryToVenafiTppCertificateAuthority(certificateAuthority);
    }

    throw new BadRequestError({ message: "Invalid certificate authority type" });
  };

  const getAzureAdcsTemplates = async ({
    caId,
    projectId,
    actor
  }: {
    caId: string;
    projectId: string;
    actor: TActorContext;
  }) => {
    const certificateAuthority = await certificateAuthorityDAL.findByIdWithAssociatedCa(caId);
    if (certificateAuthority.projectId !== projectId) throw caNotFoundError(caId);

    const permission = await projectPermissionService.getProjectPermission({
      actor,
      projectId,
      type: ProjectType.CertificateManager
    });

    permission.assert({
      action: ProjectPermissionCertificateAuthorityActions.Read,
      subject: ProjectPermissionSub.CertificateAuthorities,
      fields: {
        name: certificateAuthority.name
      }
    });

    return azureAdCsFns.getTemplates({
      caId,
      projectId
    });
  };

  const getADCSTemplates = async ({
    caId,
    projectId,
    actor
  }: {
    caId: string;
    projectId: string;
    actor: TActorContext;
  }) => {
    const certificateAuthority = await certificateAuthorityDAL.findByIdWithAssociatedCa(caId);
    if (certificateAuthority.projectId !== projectId) throw caNotFoundError(caId);

    const permission = await projectPermissionService.getProjectPermission({
      actor,
      projectId,
      type: ProjectType.CertificateManager
    });

    permission.assert({
      action: ProjectPermissionCertificateAuthorityActions.Read,
      subject: ProjectPermissionSub.CertificateAuthorities,
      fields: {
        name: certificateAuthority.name
      }
    });

    return adcsFns.getCertificateTemplates({
      caId,
      projectId
    });
  };

  const getCaById = async ({
    caId,
    actor,
    isInternal
  }: {
    caId: string;
    actor: TActorContext;
    isInternal?: boolean;
  }) => {
    const ca = await certificateAuthorityDAL.findByIdWithAssociatedCa(caId);
    if (!ca) {
      throw new NotFoundError({ message: "CA not found" });
    }

    if (!isInternal) {
      const permission = await projectPermissionService.getProjectPermission({
        actor,
        projectId: ca.projectId,
        type: ProjectType.CertificateManager
      });

      permission.assert({
        action: ProjectPermissionCertificateAuthorityActions.Read,
        subject: ProjectPermissionSub.CertificateAuthorities,
        fields: {
          name: ca.name
        }
      });
    }

    return ca;
  };

  const revokeCertificate = async ({
    caId,
    serialNumber,
    reason
  }: {
    caId: string;
    serialNumber: string;
    reason: CrlReason;
  }): Promise<{ alreadyRevoked: boolean }> => {
    const ca = await certificateAuthorityDAL.findByIdWithAssociatedCa(caId);

    const caType = (ca.externalCa?.type as CaType) ?? CaType.INTERNAL;

    if (caType === CaType.AWS_PCA) {
      return awsPcaFns.revokeCertificate({ caId, serialNumber, reason });
    }

    if (caType === CaType.GCP_CAS) {
      return gcpCasFns.revokeCertificate({ caId, serialNumber, reason });
    }

    if (caType === CaType.DIGICERT) {
      const { alreadyRevoked } = await digicertFns.revokeCertificate({ caId, serialNumber, reason });
      return { alreadyRevoked };
    }

    if (caType === CaType.GODADDY) {
      return godaddyFns.revokeCertificate({ caId, serialNumber, reason });
    }

    if (caType === CaType.ZEROSSL) {
      return zerosslFns.revokeCertificate({ caId, serialNumber, reason });
    }

    if (caType === CaType.AWS_ACM_PUBLIC_CA) {
      return awsAcmPublicCaFns.revokeCertificate({ caId, serialNumber, reason });
    }

    if (caType === CaType.ADCS) {
      await adcsFns.revokeCertificate({ caId, serialNumber, reason });
      return { alreadyRevoked: false };
    }

    if (caType === CaType.ACME) {
      return acmeFns.revokeCertificate({ caId, serialNumber, reason });
    }

    throw new BadRequestError({
      message: `Certificate revocation via CA service is not supported for CA type "${caType}"`
    });
  };

  const triggerCertificateRequestValidation = async ({
    actor,
    certificateRequestId
  }: TActorInput & { certificateRequestId: string }) => {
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

    if (certificateRequest.status !== CertificateRequestStatus.PENDING_VALIDATION) {
      throw new BadRequestError({
        message: `Certificate request is not pending validation [status=${certificateRequest.status}]`
      });
    }

    if (!certificateRequest.caId) {
      throw new BadRequestError({ message: "Certificate request is not linked to a certificate authority" });
    }

    const ca = await certificateAuthorityDAL.findByIdWithAssociatedCa(certificateRequest.caId);
    const externalCaType = ca.externalCa?.type as CaType | undefined;

    const approvedRenewalAuditDeps = {
      auditLogService,
      approvalRequestDAL,
      approvalPolicyDAL,
      certificateDAL,
      certificateProfileDAL,
      pkiApplicationDAL
    };

    const certificateRequestService = {
      updateCertificateRequestStatus: async ({
        certificateRequestId: id,
        status,
        errorMessage,
        operation,
        originalCertificateId,
        error,
        failureStage
      }: TUpdateCertificateRequestStatusDTO) => {
        const updated = await certificateRequestDAL.transitionFromPending(id, status, errorMessage);
        if (updated && status === CertificateRequestStatus.FAILED) {
          await recordCertificateRequestFailure(
            {
              auditLogService,
              certificateAuthorityDAL,
              certificateProfileDAL,
              pkiApplicationDAL,
              approvalRequestDAL,
              approvalPolicyDAL,
              approvalPolicyService
            },
            {
              certificateRequest: updated,
              operation,
              originalCertificateId,
              error,
              failureStage,
              notifyApprovers: true
            }
          );
        }
        return updated;
      },
      attachCertificateToRequest: ({ certificateRequestId: id, certificateId }: TAttachCertificateToRequestDTO) =>
        attachIssuedCertificate(
          {
            ...approvedRenewalAuditDeps,
            certificateRequestDAL
          },
          { certificateRequestId: id, certificateId }
        ),
      recordApprovedRenewalIssued: ({
        certificateRequest: attachedRequest,
        certificateId
      }: {
        certificateRequest: Parameters<typeof recordApprovedRenewalIssued>[1]["certificateRequest"];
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
          { certificateRequest: attachedRequest, certificateId }
        )
    };

    type TPendingValidationResult =
      | TProcessGoDaddyRequestResult
      | TProcessDigiCertRequestResult
      | TProcessZeroSslRequestResult;

    const pendingValidationHandlers: Partial<Record<CaType, () => Promise<TPendingValidationResult>>> = {
      [CaType.GODADDY]: () =>
        processGoDaddyPendingValidationRequest(
          {
            certificateAuthorityDAL,
            appConnectionDAL,
            kmsDataKeyService,
            certificateRequestDAL,
            certificateRequestService,
            resourceMetadataDAL,
            godaddyFns,
            projectDAL,
            telemetryService,
            pkiAlertV2Queue,
            certificateAlertEventEmitter
          },
          certificateRequest
        ),
      [CaType.DIGICERT]: () =>
        processDigiCertPendingValidationRequest(
          {
            certificateAuthorityDAL,
            appConnectionDAL,
            kmsDataKeyService,
            certificateRequestDAL,
            certificateRequestService,
            digicertFns,
            projectDAL,
            telemetryService,
            pkiAlertV2Queue,
            certificateAlertEventEmitter,
            certificateSyncDAL,
            pkiSyncDAL,
            pkiSyncQueue
          },
          certificateRequest
        ),
      [CaType.ZEROSSL]: () =>
        processZeroSslPendingValidationRequest(
          {
            certificateAuthorityDAL,
            appConnectionDAL,
            kmsDataKeyService,
            certificateRequestDAL,
            certificateRequestService,
            resourceMetadataDAL,
            approvedRenewalAuditDeps,
            zerosslFns,
            projectDAL,
            telemetryService,
            pkiAlertV2Queue,
            certificateAlertEventEmitter,
            asyncIssuedCertificateDeps: {
              certificateDAL,
              certificateProfileDAL,
              pkiApplicationProfileDAL,
              apiEnrollmentConfigDAL,
              certificateSyncDAL,
              pkiSyncDAL,
              pkiSyncQueue
            }
          },
          certificateRequest
        )
    };

    const runValidation = externalCaType ? pendingValidationHandlers[externalCaType] : undefined;
    if (!runValidation) {
      const supportedCas = (Object.keys(pendingValidationHandlers) as CaType[]).map(
        (type) => CERTIFICATE_AUTHORITIES_TYPE_MAP[type]
      );
      const formattedSupportedCas =
        supportedCas.length > 1
          ? `${supportedCas.slice(0, -1).join(", ")}, and ${supportedCas[supportedCas.length - 1]}`
          : supportedCas[0];
      throw new BadRequestError({
        message: `Manual validation is only supported for ${formattedSupportedCas} certificate authorities [caType=${ca.externalCa?.type}]`
      });
    }

    const result = await runValidation();

    let resolvedStatus: typeof result.status | CertificateRequestStatus = result.status;
    if (externalCaType === CaType.DIGICERT && result.status === DigiCertProcessorOutcome.Skipped) {
      const latestRequest = await certificateRequestDAL.findById(certificateRequestId, certificateDAL.primaryNode());
      if (
        latestRequest &&
        (latestRequest.status === CertificateRequestStatus.ISSUED ||
          latestRequest.status === CertificateRequestStatus.FAILED)
      ) {
        resolvedStatus = latestRequest.status;
      }
    }

    return {
      ...result,
      status: resolvedStatus,
      projectId: certificateRequest.projectId,
      commonName: certificateRequest.commonName ?? null,
      applicationId: certificateRequest.applicationId ?? null,
      applicationName: certificateRequest.applicationId
        ? ((await pkiApplicationDAL.findById(certificateRequest.applicationId))?.name ?? null)
        : null
    };
  };

  return {
    createCertificateAuthority,
    findCertificateAuthorityById,
    listCertificateAuthoritiesByProjectId,
    getCertificateAuthorityQuota,
    findCertificateAuthorityByNameAndProjectId,
    updateCertificateAuthority,
    deleteCertificateAuthority,
    getAzureAdcsTemplates,
    getADCSTemplates,
    getCaById,
    deprecatedUpdateCertificateAuthority,
    deprecatedDeleteCertificateAuthority,
    revokeCertificate,
    triggerCertificateRequestValidation
  };
};
