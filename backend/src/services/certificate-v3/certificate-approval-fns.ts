import { randomUUID } from "crypto";
import { Knex } from "knex";

import { TCertificates } from "@app/db/schemas";
import { TCertManagerService } from "@app/domains/certificates/cert-manager/ce/module";
import { TKmsDataKeyService, TKmsKeyService } from "@app/domains/platform/kms-core/ce/module";
import { TLicenseService } from "@app/domains/platform/license/ce/module";
import { TKeyStoreFactory } from "@app/keystore/keystore";
import { extractAlgorithmsFromCSR } from "@app/lib/certificates/csr";
import { BadRequestError, NotFoundError } from "@app/lib/errors";
import { logger } from "@app/lib/logger";
import { ms } from "@app/lib/ms";
import { getResourceLimits } from "@app/lib/resource-limits";
import { validateAcmIssuanceInputs } from "@app/services/certificate-authority/aws-acm-public-ca/aws-acm-public-ca-certificate-authority-fns";
import { validateAwsPcaCaIssuanceInputs } from "@app/services/certificate-authority/aws-pca/aws-pca-certificate-authority-validators";
import { TCertificateAuthorityDALFactory } from "@app/services/certificate-authority/certificate-authority-dal";
import { CaType } from "@app/services/certificate-authority/certificate-authority-enums";
import { assertCaInProfileProject } from "@app/services/certificate-authority/certificate-authority-fns";
import {
  caAllowsOrderWithoutTtl,
  caSignsCsrAsSent,
  caUsesExternalIssuanceQueue
} from "@app/services/certificate-authority/certificate-authority-maps";
import { TCertificateIssuanceQueueFactory } from "@app/services/certificate-authority/certificate-issuance-queue";
import { TInternalCertificateAuthorityServiceFactory } from "@app/services/certificate-authority/internal/internal-certificate-authority-service";
import {
  extractCertificateRequestFromCSR,
  extractCsrEncodedNames
} from "@app/services/certificate-common/certificate-csr-utils";
import {
  parseIssuedCustomExtensions,
  readStoredCustomExtensions,
  toRequestCustomExtensions,
  TRequestCustomExtension,
  TResolvedCustomExtension
} from "@app/services/certificate-common/certificate-extension-fns";
import {
  toAsciiDomainComponents,
  withAsciiDomainComponents
} from "@app/services/certificate-common/certificate-idn-fns";
import {
  describePolicyViolations,
  findMissingPolicyAlgorithmViolations
} from "@app/services/certificate-policy/certificate-policy-fns";
import { TCertificatePolicyServiceFactory } from "@app/services/certificate-policy/certificate-policy-service";
import { TCertificateRequest } from "@app/services/certificate-policy/certificate-policy-types";
import { TCertificateProfileDALFactory } from "@app/services/certificate-profile/certificate-profile-dal";
import {
  certificateProfileNotFoundError,
  profileHasNoCaError,
  selfSignedProfileCannotSignCsrError
} from "@app/services/certificate-profile/certificate-profile-errors";
import {
  EnrollmentType,
  ISSUER_NAMED_ENROLLMENT_TYPES,
  IssuerType
} from "@app/services/certificate-profile/certificate-profile-types";
import { TCertificateSyncDALFactory } from "@app/services/certificate-sync/certificate-sync-dal";
import {
  CertificateApplicationAlertEvent,
  TCertificateAlertEventEmitter,
  TCertificateAlertEventInput
} from "@app/services/certificate/certificate-alert-events";
import { TCertificateBodyDALFactory } from "@app/services/certificate/certificate-body-dal";
import { TCertificateDALFactory } from "@app/services/certificate/certificate-dal";
import { assertCertificateNotDeleted, assertCertificateNotRevoked } from "@app/services/certificate/certificate-fns";
import { TCertificateSecretDALFactory } from "@app/services/certificate/certificate-secret-dal";
import { CertKeyAlgorithm, CertSignatureAlgorithm, CertStatus } from "@app/services/certificate/certificate-types";
import { TApiEnrollmentConfigDALFactory } from "@app/services/enrollment-config/api-enrollment-config-dal";
import { TPkiAlertV2QueueServiceFactory } from "@app/services/pki-alert-v2/pki-alert-v2-queue";
import { PkiAlertEventType } from "@app/services/pki-alert-v2/pki-alert-v2-types";
import { TPkiApplicationProfileDALFactory } from "@app/services/pki-application/pki-application-profile-dal";
import { TPkiSyncDALFactory } from "@app/services/pki-sync/pki-sync-dal";
import {
  linkRenewedCertificateWithSyncsAndMetadata,
  queueCertificateFilterReconcile,
  syncRenewedCertificate,
  TRenewedCertificateSyncDAL
} from "@app/services/pki-sync/pki-sync-utils";
import { TProjectDALFactory } from "@app/services/project/project-dal";
import { TResourceMetadataDALFactory } from "@app/services/resource-metadata/resource-metadata-dal";
import { copyMetadataFromRequestToCertificate } from "@app/services/resource-metadata/resource-metadata-fns";

import {
  CertExtendedKeyUsageType,
  CertKeyUsageType,
  CertPolicyState
} from "../certificate-common/certificate-constants";
import {
  calculateFinalRenewBeforeDays,
  extractCertificateFromBuffer,
  getEffectiveAlgorithms,
  resolveEffectiveApiConfig,
  validateAlgorithmCompatibility,
  validateCaSupport
} from "../certificate-common/certificate-issuance-utils";
import {
  assertCertificateQuotaForProject,
  assertCertificatesPerApplicationLimit,
  replacesLiveCertificate,
  recordNewCertificateQuotaKey
} from "../certificate-common/certificate-quota-fns";
import {
  bufferToString,
  buildCertificateSubjectFromTemplate,
  buildSubjectAlternativeNamesFromTemplate,
  convertExtendedKeyUsageArrayToLegacy,
  convertKeyUsageArrayToLegacy,
  mapEnumsForValidation,
  normalizeDateForApi
} from "../certificate-common/certificate-utils";
import { TCertificateRequestDALFactory } from "../certificate-request/certificate-request-dal";
import { CertificateRequestStatus } from "../certificate-request/certificate-request-types";
import { TPkiSyncQueueFactory } from "../pki-sync/pki-sync-queue";
import { prepareSelfSignedCertificate, TPreparedSelfSignedCertificate } from "./certificate-self-signed-fns";
import {
  applyIssuerNameOverride,
  applyProfileDefaults,
  buildIssuanceSubject,
  resolveSignedAltNameEntries,
  ttlFromValidityDates,
  validateExternalCaIssuanceInputs
} from "./certificate-v3-fns";
import { TAltNameEntry, TCertificateIssuanceResponse, TIssuerNameOverride } from "./certificate-v3-types";

export type TCertificateRequestPreSignHook = (
  certificateRequest: NonNullable<Awaited<ReturnType<TCertificateRequestDALFactory["findById"]>>>
) => Promise<void>;

export type TIssueCertificateFromApprovedRequestDeps = {
  certificateRequestDAL: Pick<TCertificateRequestDALFactory, "updateById" | "findById">;
  certificateProfileDAL: Pick<TCertificateProfileDALFactory, "findByIdWithConfigs">;
  certificateAuthorityDAL: Pick<TCertificateAuthorityDALFactory, "findByIdWithAssociatedCa">;
  internalCaService: Pick<TInternalCertificateAuthorityServiceFactory, "signCertFromCa" | "issueCertFromCa">;
  certificateDAL: Pick<
    TCertificateDALFactory,
    | "findById"
    | "findByIdForUpdate"
    | "updateById"
    | "transaction"
    | "create"
    | "primaryNode"
    | "countByApplication"
    | "countByProfileWithoutApplication"
  >;
  pkiSyncQueue: Pick<TPkiSyncQueueFactory, "queuePkiSyncSyncCertificatesById" | "queuePkiSyncLinkMatchingCertificates">;
  pkiSyncDAL: Pick<TPkiSyncDALFactory, "find">;
  certificateSyncDAL: TRenewedCertificateSyncDAL & Pick<TCertificateSyncDALFactory, "primaryNode">;
  certificateBodyDAL: Pick<TCertificateBodyDALFactory, "create">;
  certificateSecretDAL: Pick<TCertificateSecretDALFactory, "create">;
  kmsDataKeyService: TKmsDataKeyService;
  kmsKeyService: TKmsKeyService;
  projectDAL: TProjectDALFactory;
  certificatePolicyService: Pick<TCertificatePolicyServiceFactory, "validateCertificateRequest" | "getPolicyById">;
  certificateIssuanceQueue: Pick<TCertificateIssuanceQueueFactory, "queueCertificateIssuance">;
  resourceMetadataDAL: Pick<TResourceMetadataDALFactory, "find" | "insertMany">;
  pkiApplicationProfileDAL: Pick<TPkiApplicationProfileDALFactory, "findOneByApplicationAndProfile">;
  apiEnrollmentConfigDAL: Pick<TApiEnrollmentConfigDALFactory, "findById">;
  licenseService: TLicenseService;
  certManagerService: TCertManagerService;
  keyStore: Pick<TKeyStoreFactory, "getItem" | "setItemWithExpiry" | "deleteItem">;
  pkiAlertV2Queue?: Pick<TPkiAlertV2QueueServiceFactory, "queueCertificateEvent">;
  certificateAlertEventEmitter: Pick<TCertificateAlertEventEmitter, "emit">;
  enrollmentPreSignHooks?: Partial<Record<EnrollmentType, TCertificateRequestPreSignHook>>;
};

export type TCertificateApprovalService = {
  issueCertificate: (
    certificateRequestId: string,
    renewalOfCertificateId?: string
  ) => Promise<TCertificateIssuanceResponse>;
};

const buildRevalidationRequest = ({
  csr,
  commonName,
  organization,
  organizationalUnit,
  country,
  state,
  locality,
  keyUsages,
  extendedKeyUsages,
  keyAlgorithm,
  signatureAlgorithm,
  notBefore,
  notAfter,
  altNames,
  basicConstraints,
  customExtensions,
  profileDefaults,
  ttl,
  isCsrSignedAsSent = false
}: {
  csr?: string | null;
  commonName?: string | null;
  organization?: string | null;
  organizationalUnit?: string | null;
  country?: string | null;
  state?: string | null;
  locality?: string | null;
  keyUsages?: string[] | null;
  extendedKeyUsages?: string[] | null;
  keyAlgorithm?: string | null;
  signatureAlgorithm?: string | null;
  notBefore?: Date | null;
  notAfter?: Date | null;
  altNames?: TAltNameEntry[] | null;
  basicConstraints?: { isCA: boolean; pathLength?: number | null } | null;
  customExtensions?: TRequestCustomExtension[];
  profileDefaults: Parameters<typeof applyProfileDefaults>[1];
  ttl?: string;
  isCsrSignedAsSent?: boolean;
}): TCertificateRequest => {
  const csrRequest = csr ? extractCertificateRequestFromCSR(csr) : undefined;
  const reconstructedRequest: TCertificateRequest = csrRequest
    ? applyProfileDefaults(
        csrRequest.commonName || !commonName ? csrRequest : { ...csrRequest, commonName },
        profileDefaults
      )
    : applyProfileDefaults(
        {
          commonName: commonName || undefined,
          organization: organization || undefined,
          organizationalUnit: organizationalUnit || undefined,
          country: country || undefined,
          state: state || undefined,
          locality: locality || undefined,
          keyUsages: (keyUsages as CertKeyUsageType[] | null) || undefined,
          extendedKeyUsages: (extendedKeyUsages as CertExtendedKeyUsageType[] | null) || undefined,
          subjectAlternativeNames: altNames ?? undefined,
          keyAlgorithm: keyAlgorithm || undefined,
          signatureAlgorithm: signatureAlgorithm || undefined
        },
        profileDefaults
      );

  const mappedRequest = mapEnumsForValidation(withAsciiDomainComponents(reconstructedRequest));
  if (csr) {
    const { keyAlgorithm: csrKeyAlg, signatureAlgorithm: csrSigAlg } = extractAlgorithmsFromCSR(csr);
    mappedRequest.keyAlgorithm = csrKeyAlg;
    mappedRequest.signatureAlgorithm = csrSigAlg;
    if (altNames?.length && !isCsrSignedAsSent) {
      mappedRequest.subjectAlternativeNames = altNames;
    }
  }
  // The stored value wins over anything reconstructed from the CSR or profile defaults.
  if (customExtensions?.length) {
    mappedRequest.customExtensions = customExtensions;
  }

  if (basicConstraints) {
    mappedRequest.basicConstraints = {
      isCA: basicConstraints.isCA,
      pathLength: basicConstraints.pathLength ?? undefined
    };
  }
  if (notAfter) {
    mappedRequest.notBefore = notBefore || undefined;
    mappedRequest.notAfter = notAfter;
  } else if (ttl) {
    mappedRequest.validity = { ttl };
  }

  return mappedRequest;
};

export const certificateApprovalServiceFactory = (
  deps: TIssueCertificateFromApprovedRequestDeps
): TCertificateApprovalService => {
  const {
    certificateRequestDAL,
    certificateProfileDAL,
    certificateAuthorityDAL,
    internalCaService,
    certificateDAL,
    certificateBodyDAL,
    certificateSecretDAL,
    kmsDataKeyService,
    kmsKeyService,
    projectDAL,
    licenseService,
    certManagerService,
    keyStore,
    certificatePolicyService,
    certificateIssuanceQueue,
    resourceMetadataDAL,
    pkiApplicationProfileDAL,
    apiEnrollmentConfigDAL,
    pkiSyncQueue,
    pkiSyncDAL,
    certificateSyncDAL,
    pkiAlertV2Queue,
    certificateAlertEventEmitter,
    enrollmentPreSignHooks
  } = deps;

  const $emitIssuanceAlert = (input: Omit<TCertificateAlertEventInput, "eventType">, tx: Knex) =>
    certificateAlertEventEmitter.emit({ ...input, eventType: CertificateApplicationAlertEvent.Issuance }, tx);

  const $assertApprovedRequestWithinApplicationLimit = async ({
    projectId,
    applicationId,
    profileId,
    renewalOfCertificateId
  }: {
    projectId: string;
    applicationId?: string | null;
    profileId: string;
    renewalOfCertificateId?: string;
  }) => {
    if (await replacesLiveCertificate(certificateDAL, renewalOfCertificateId)) return;
    const project = await projectDAL.findById(projectId);
    await assertCertificatesPerApplicationLimit({
      resourceLimits: await getResourceLimits(licenseService, project.orgId),
      certificateDAL,
      projectId,
      applicationId,
      profileId
    });
  };

  const $queueIssuanceAlert = async (certificateId: string, projectId: string, applicationId?: string | null) => {
    try {
      await pkiAlertV2Queue?.queueCertificateEvent({
        certificateId,
        projectId,
        eventType: PkiAlertEventType.ISSUANCE,
        applicationId: applicationId ?? null
      });
    } catch (error) {
      logger.warn(
        error,
        `Failed to queue PKI issuance alert event for approved request [certificateId=${certificateId}]`
      );
    }
  };

  // Requests were authorized at creation, so just load the profile.
  const $getProfile = async (profileId: string) => {
    const profile = await certificateProfileDAL.findByIdWithConfigs(profileId);
    if (!profile) {
      throw certificateProfileNotFoundError(profileId);
    }
    return profile;
  };

  // Not persistSelfSignedCertificate: this flow stores customExtensions but none of the other fields
  // extractCertificateFields adds.
  const $persistSelfSignedCertificate = async ({
    prepared,
    certificateRequest,
    profile,
    effectiveAlgorithms,
    customExtensions,
    tx
  }: {
    prepared: TPreparedSelfSignedCertificate;
    certificateRequest: {
      commonName?: string;
      keyUsages?: CertKeyUsageType[];
      extendedKeyUsages?: CertExtendedKeyUsageType[];
    };
    profile?: { id: string; projectId: string } | null;
    effectiveAlgorithms: {
      signatureAlgorithm: CertSignatureAlgorithm;
      keyAlgorithm: CertKeyAlgorithm;
    };
    customExtensions?: TResolvedCustomExtension[];
    tx: Parameters<TCertificateDALFactory["create"]>[1];
  }) => {
    const { selfSignedResult } = prepared;
    const projectId = profile?.projectId;
    if (!projectId) {
      throw new BadRequestError({ message: "Project ID is required for certificate creation" });
    }

    const subjectCommonName =
      (selfSignedResult.certificateSubject.common_name as string) || certificateRequest.commonName || "";

    const certificateData = await certificateDAL.create(
      {
        serialNumber: selfSignedResult.serialNumber,
        friendlyName: subjectCommonName,
        commonName: subjectCommonName,
        altNames: selfSignedResult.subjectAlternativeNames.map((san) => san.value).join(","),
        status: CertStatus.ACTIVE,
        notBefore: selfSignedResult.notBefore,
        notAfter: selfSignedResult.notAfter,
        projectId,
        keyUsages: convertKeyUsageArrayToLegacy(certificateRequest.keyUsages) || [],
        extendedKeyUsages: convertExtendedKeyUsageArrayToLegacy(certificateRequest.extendedKeyUsages) || [],
        customExtensions: JSON.stringify(parseIssuedCustomExtensions(selfSignedResult.certificate, customExtensions)),
        profileId: profile?.id || null,
        signatureAlgorithm: effectiveAlgorithms.signatureAlgorithm,
        keyAlgorithm: effectiveAlgorithms.keyAlgorithm
      },
      tx
    );

    await certificateBodyDAL.create(
      { certId: certificateData.id, encryptedCertificate: prepared.encryptedCertificate },
      tx
    );
    await certificateSecretDAL.create(
      { certId: certificateData.id, encryptedPrivateKey: prepared.encryptedPrivateKey },
      tx
    );

    return { selfSignedResult, certificateData };
  };

  const $processCSRSigningRequest = async (
    certRequest: NonNullable<Awaited<ReturnType<TCertificateRequestDALFactory["findById"]>>>,
    certificateRequestId: string,
    profileId: string,
    ttl: string,
    renewalOfCertificateId?: string
  ): Promise<TCertificateIssuanceResponse> => {
    const { csr } = certRequest;

    const profile = await $getProfile(profileId);

    if (!profile.caId) {
      throw selfSignedProfileCannotSignCsrError(profile.slug);
    }

    const ca = await certificateAuthorityDAL.findByIdWithAssociatedCa(profile.caId);

    assertCaInProfileProject(ca, profile);

    validateCaSupport(ca, "CSR signing");

    const certPolicy = await certificatePolicyService.getPolicyById({
      actor: undefined,
      policyId: profile.certificatePolicyId,
      internal: true
    });

    validateAlgorithmCompatibility(ca, certPolicy);

    const csrBasicConstraints = certRequest.basicConstraints as { isCA: boolean; pathLength?: number } | undefined;
    const policyIsCAState: CertPolicyState =
      (certPolicy.basicConstraints?.isCA as CertPolicyState) || CertPolicyState.DENIED;

    if (csrBasicConstraints?.isCA && policyIsCAState === CertPolicyState.DENIED) {
      throw new BadRequestError({
        message:
          "CA certificate issuance is not allowed by the current policy. The policy's CA:true basicConstraints must be set to 'allowed' or 'required'."
      });
    }

    let effectiveBasicConstraints = csrBasicConstraints;
    const storedPathLength = csrBasicConstraints?.pathLength;
    let effectivePathLength = storedPathLength !== undefined && storedPathLength >= 0 ? storedPathLength : undefined;

    if (csrBasicConstraints?.isCA && policyIsCAState !== CertPolicyState.DENIED) {
      const policyMaxPathLength = certPolicy.basicConstraints?.maxPathLength;
      effectiveBasicConstraints = {
        isCA: true,
        pathLength: policyMaxPathLength
      };
      if (
        policyMaxPathLength !== undefined &&
        policyMaxPathLength !== null &&
        policyMaxPathLength !== -1 &&
        (csrBasicConstraints.pathLength === undefined || csrBasicConstraints.pathLength === null)
      ) {
        effectivePathLength = policyMaxPathLength;
      }
    }

    const csrRequest = extractCertificateRequestFromCSR(csr || "");
    const issuerNameOverride: TIssuerNameOverride | undefined =
      certRequest.enrollmentType && ISSUER_NAMED_ENROLLMENT_TYPES.has(certRequest.enrollmentType)
        ? {
            commonName: certRequest.commonName ?? undefined,
            altNames: (certRequest.altNames as TAltNameEntry[] | null) ?? []
          }
        : undefined;
    const reconstructedRequest = applyProfileDefaults(
      applyIssuerNameOverride(
        csrRequest.commonName || !certRequest.commonName
          ? csrRequest
          : { ...csrRequest, commonName: certRequest.commonName },
        issuerNameOverride,
        profile.defaults
      ),
      profile.defaults
    );
    // Read before converting domain components, as the order path does. An issuer name override
    // replaces the CSR's names, so they are never signed.
    const csrEncodedNames = issuerNameOverride ? undefined : extractCsrEncodedNames(csr || "");
    if (reconstructedRequest.domainComponents) {
      reconstructedRequest.domainComponents = toAsciiDomainComponents(reconstructedRequest.domainComponents);
    }
    const { keyAlgorithm: reconstructedKeyAlg, signatureAlgorithm: reconstructedSigAlg } = extractAlgorithmsFromCSR(
      csr || ""
    );
    const mappedReconstructedRequest = mapEnumsForValidation(reconstructedRequest);
    const reviewedAltNames = certRequest.altNames as TAltNameEntry[] | null;
    const altNameEntries =
      (reviewedAltNames?.length ?? 0) > (csrRequest.subjectAlternativeNames?.length ?? 0)
        ? (reviewedAltNames ?? undefined)
        : undefined;
    if (altNameEntries) {
      mappedReconstructedRequest.subjectAlternativeNames = altNameEntries;
    }
    mappedReconstructedRequest.keyAlgorithm = reconstructedKeyAlg;
    mappedReconstructedRequest.signatureAlgorithm = certRequest.signatureAlgorithm ?? reconstructedSigAlg;
    if (certRequest.notAfter) {
      mappedReconstructedRequest.notBefore = certRequest.notBefore || undefined;
      mappedReconstructedRequest.notAfter = certRequest.notAfter;
    } else if (certRequest.notBefore) {
      // A backdated notBefore makes the certificate longer than the TTL, so fix the end now and sign the same span the
      // policy checks; letting the signer compute it later would sign past what the policy allowed.
      mappedReconstructedRequest.notBefore = certRequest.notBefore;
      mappedReconstructedRequest.notAfter = new Date(Date.now() + ms(ttl));
    } else {
      mappedReconstructedRequest.validity = { ttl };
    }
    if (effectiveBasicConstraints) {
      mappedReconstructedRequest.basicConstraints = effectiveBasicConstraints;
    }
    mappedReconstructedRequest.customExtensions = toRequestCustomExtensions(certRequest.customExtensions);

    // Same re-check the non-CSR branch does: this path returns before that one runs, and an approval
    // can land days after the count it was compared against at submit.
    const {
      quotaOrgId: csrQuotaOrgId,
      isNewQuotaKey: isNewCsrQuotaKey,
      isWildcard: isCsrWildcard
    } = await assertCertificateQuotaForProject({
      projectId: profile.projectId,
      commonName: mappedReconstructedRequest.commonName,
      // A CSR-derived request carries its SANs in subjectAlternativeNames, not altNames.
      altNames: (mappedReconstructedRequest.subjectAlternativeNames ?? [])
        .map((san: { value: string }) => san.value)
        .join(","),
      deps: { projectDAL, licenseService, certManagerService, keyStore },
      isApprovedRequest: true
    });
    await $assertApprovedRequestWithinApplicationLimit({
      projectId: profile.projectId,
      applicationId: certRequest.applicationId,
      profileId: profile.id,
      renewalOfCertificateId
    });

    const revalidationResult = await certificatePolicyService.validateCertificateRequest(
      profile.certificatePolicyId,
      mappedReconstructedRequest,
      {
        encodedNames: csrEncodedNames,
        issuerAddedExtensions: readStoredCustomExtensions(certRequest.customExtensions).filter(
          (extension) => extension.issuerAdded
        )
      }
    );
    if (!revalidationResult.isValid) {
      throw new BadRequestError({
        message: describePolicyViolations(revalidationResult.errors)
      });
    }
    const subjectOverride = buildIssuanceSubject(csr || "", reconstructedRequest, issuerNameOverride);

    // This path is already intent-first: the certificate request exists (it was created when the
    // approval was requested), so it only needs the same treatment as direct issuance — no
    // transaction held across the CA key access and signing, with the bookkeeping committed
    // atomically alongside the certificate rows via onPersisted.
    const effectiveApiConfig = await resolveEffectiveApiConfig({
      applicationId: certRequest.applicationId ?? undefined,
      profileId,
      profileApiConfig: profile.apiConfig,
      pkiApplicationProfileDAL,
      apiEnrollmentConfigDAL
    });

    let replacedCertificateId: string | null = null;
    const certResult = await internalCaService.signCertFromCa({
      isInternal: true,
      caId: ca.id,
      csr: csr || "",
      ttl,
      subjectOverride,
      altNameEntries: resolveSignedAltNameEntries(altNameEntries, issuerNameOverride),
      keyUsages: reconstructedRequest.keyUsages
        ? convertKeyUsageArrayToLegacy(reconstructedRequest.keyUsages)
        : undefined,
      extendedKeyUsages: reconstructedRequest.extendedKeyUsages
        ? convertExtendedKeyUsageArrayToLegacy(reconstructedRequest.extendedKeyUsages)
        : undefined,
      notBefore: normalizeDateForApi(certRequest.notBefore || undefined),
      notAfter: normalizeDateForApi(mappedReconstructedRequest.notAfter),
      signatureAlgorithm: certRequest.signatureAlgorithm || undefined,
      keyAlgorithm: certRequest.keyAlgorithm || undefined,
      customExtensions: revalidationResult.resolvedCustomExtensions,
      isFromProfile: true,
      basicConstraints: effectiveBasicConstraints,
      pathLength: effectivePathLength,
      onPersisted: async (newCert, tx) => {
        const finalRenewBeforeDays = calculateFinalRenewBeforeDays(
          { apiConfig: effectiveApiConfig },
          ttl,
          new Date(newCert.notAfter)
        );

        const updateData: { profileId: string; renewBeforeDays?: number; applicationId?: string } = { profileId };
        if (finalRenewBeforeDays !== undefined) {
          updateData.renewBeforeDays = finalRenewBeforeDays;
        }
        if (certRequest.applicationId) {
          updateData.applicationId = certRequest.applicationId;
        }
        await certificateDAL.updateById(newCert.id, updateData, tx);

        await certificateRequestDAL.updateById(
          certificateRequestId,
          {
            status: CertificateRequestStatus.ISSUED,
            certificateId: newCert.id
          },
          tx
        );

        // Copy metadata from cert request to newly issued cert
        await copyMetadataFromRequestToCertificate(resourceMetadataDAL, {
          certificateRequestId,
          certificateId: newCert.id,
          tx
        });

        if (renewalOfCertificateId) {
          // Locks the certificate the client renewed from, so a second re-enrollment with it waits and links to the new end.
          const original = await certificateDAL.findByIdForUpdate(renewalOfCertificateId, tx);
          if (original) {
            assertCertificateNotDeleted(original);
            assertCertificateNotRevoked(original);
          }
          replacedCertificateId = await linkRenewedCertificateWithSyncsAndMetadata(
            { certificateDAL, certificateSyncDAL, resourceMetadataDAL },
            renewalOfCertificateId,
            newCert.id,
            tx
          );
        }

        await $emitIssuanceAlert(
          {
            certificateId: newCert.id,
            projectId: profile.projectId,
            orgId: profile.project?.orgId,
            applicationId: certRequest.applicationId
          },
          tx
        );
      }
    });

    const { certificate, certificateChain, issuingCaCertificate, serialNumber } = certResult;

    await $queueIssuanceAlert(certResult.certificateId, profile.projectId, certRequest.applicationId);

    if (certResult.certificateId && certRequest.applicationId) {
      await queueCertificateFilterReconcile(certResult.certificateId, certRequest.applicationId, pkiSyncQueue);
    }

    if (replacedCertificateId) {
      await syncRenewedCertificate(
        {
          renewedCertificateId: certResult.certificateId,
          replacedCertificateId,
          applicationId: certRequest.applicationId
        },
        { certificateSyncDAL, pkiSyncDAL, pkiSyncQueue }
      );
    }

    const certificateString = extractCertificateFromBuffer(certificate as unknown as Buffer);
    const certificateChainString = extractCertificateFromBuffer(certificateChain as unknown as Buffer);

    if (isNewCsrQuotaKey) await recordNewCertificateQuotaKey(csrQuotaOrgId, { keyStore }, isCsrWildcard);

    return {
      status: CertificateRequestStatus.ISSUED,
      certificate: certificateString,
      issuingCaCertificate: extractCertificateFromBuffer(issuingCaCertificate as unknown as Buffer),
      certificateChain: certificateChainString,
      serialNumber,
      certificateId: certResult.certificateId,
      certificateRequestId,
      projectId: profile.projectId,
      profileName: profile.slug,
      commonName: certResult.commonName || ""
    };
  };

  const $processExternalCARequest = async (
    certRequest: NonNullable<Awaited<ReturnType<TCertificateRequestDALFactory["findById"]>>>,
    certificateRequestId: string,
    profile: NonNullable<Awaited<ReturnType<TCertificateProfileDALFactory["findByIdWithConfigs"]>>>,
    altNames: TAltNameEntry[] | null,
    ttl?: string,
    renewalOfCertificateId?: string
  ): Promise<TCertificateIssuanceResponse | null> => {
    if (!profile.caId) {
      return null;
    }

    const targetCa = await certificateAuthorityDAL.findByIdWithAssociatedCa(profile.caId);
    if (!targetCa) {
      return null;
    }

    assertCaInProfileProject(targetCa, profile);

    const caType = (targetCa.externalCa?.type as CaType) ?? CaType.INTERNAL;

    if (!caUsesExternalIssuanceQueue(caType)) {
      return null;
    }

    // Pre-flight validation for ACM — fail the approval synchronously rather than
    // letting the job produce a FAILED request row after the approver already accepted.
    if (caType === CaType.AWS_ACM_PUBLIC_CA) {
      validateAcmIssuanceInputs({
        csr: certRequest.csr || undefined,
        keyAlgorithm: certRequest.keyAlgorithm || undefined,
        altNames: altNames ?? undefined,
        ttl,
        organization: certRequest.organization || undefined,
        organizationalUnit: certRequest.organizationalUnit || undefined,
        country: certRequest.country || undefined,
        state: certRequest.state || undefined,
        locality: certRequest.locality || undefined
      });
    }

    if (caType === CaType.AWS_PCA) {
      validateAwsPcaCaIssuanceInputs({
        basicConstraints: certRequest.basicConstraints as { isCA: boolean; pathLength?: number | null } | null
      });
    }

    validateExternalCaIssuanceInputs(caType, {
      csr: certRequest.csr,
      keyAlgorithm: certRequest.keyAlgorithm || undefined,
      altNames: altNames ?? undefined,
      commonName: certRequest.commonName ?? undefined,
      ttl
    });

    const queueTtl = caAllowsOrderWithoutTtl(caType) ? ttl : ttl || "1y";

    // Read before buildRevalidationRequest converts domain components, as the order path does.
    const csrEncodedNames = certRequest.csr ? extractCsrEncodedNames(certRequest.csr) : undefined;
    const mappedReconstructedRequest = buildRevalidationRequest({
      csr: certRequest.csr,
      commonName: certRequest.commonName,
      organization: certRequest.organization,
      organizationalUnit: certRequest.organizationalUnit,
      country: certRequest.country,
      state: certRequest.state,
      locality: certRequest.locality,
      keyUsages: certRequest.keyUsages,
      extendedKeyUsages: certRequest.extendedKeyUsages,
      keyAlgorithm: certRequest.keyAlgorithm,
      signatureAlgorithm: certRequest.signatureAlgorithm,
      notBefore: certRequest.notBefore,
      notAfter: certRequest.notAfter,
      altNames,
      basicConstraints: certRequest.basicConstraints as { isCA: boolean; pathLength?: number | null } | null,
      customExtensions: toRequestCustomExtensions(certRequest.customExtensions),
      profileDefaults: profile.defaults,
      ttl: queueTtl,
      isCsrSignedAsSent: caSignsCsrAsSent(caType)
    });

    // This branch returns before the shared re-check below, so it needs its own. Not recorded: the
    // issuance queue creates the certificate later, once the external CA responds.
    await assertCertificateQuotaForProject({
      projectId: profile.projectId,
      commonName: mappedReconstructedRequest.commonName,
      altNames: (mappedReconstructedRequest.subjectAlternativeNames ?? []).map((san) => san.value).join(","),
      deps: { projectDAL, licenseService, certManagerService, keyStore },
      isApprovedRequest: true
    });
    await $assertApprovedRequestWithinApplicationLimit({
      projectId: profile.projectId,
      applicationId: certRequest.applicationId,
      profileId: profile.id,
      renewalOfCertificateId
    });

    const revalidationResult = await certificatePolicyService.validateCertificateRequest(
      profile.certificatePolicyId,
      mappedReconstructedRequest,
      csrEncodedNames ? { encodedNames: csrEncodedNames } : undefined
    );
    if (!revalidationResult.isValid) {
      throw new BadRequestError({
        message: describePolicyViolations(revalidationResult.errors)
      });
    }

    const orderId = randomUUID();

    await certificateIssuanceQueue.queueCertificateIssuance({
      certificateId: orderId,
      profileId: profile.id,
      caId: profile.caId || "",
      caType,
      ttl: queueTtl,
      signatureAlgorithm: certRequest.signatureAlgorithm || "",
      keyAlgorithm: certRequest.keyAlgorithm || "",
      commonName: mappedReconstructedRequest.commonName || "",
      altNames:
        mappedReconstructedRequest.subjectAlternativeNames?.map((san) => ({ type: san.type, value: san.value })) || [],
      keyUsages: convertKeyUsageArrayToLegacy(mappedReconstructedRequest.keyUsages) || [],
      extendedKeyUsages: convertExtendedKeyUsageArrayToLegacy(mappedReconstructedRequest.extendedKeyUsages) || [],
      certificateRequestId,
      csr: certRequest.csr || undefined,
      organization: mappedReconstructedRequest.organization || undefined,
      organizationalUnit: mappedReconstructedRequest.organizationalUnit || undefined,
      country: mappedReconstructedRequest.country || undefined,
      state: mappedReconstructedRequest.state || undefined,
      locality: mappedReconstructedRequest.locality || undefined,
      basicConstraints: certRequest.basicConstraints as { isCA: boolean; pathLength?: number | null } | null,
      customExtensions: revalidationResult.resolvedCustomExtensions,
      ...(certRequest.applicationId && { applicationId: certRequest.applicationId }),
      ...(renewalOfCertificateId && { isRenewal: true, originalCertificateId: renewalOfCertificateId })
    });

    return {
      status: CertificateRequestStatus.PENDING,
      certificate: "",
      issuingCaCertificate: "",
      certificateChain: "",
      serialNumber: "",
      certificateId: "",
      certificateRequestId,
      projectId: profile.projectId,
      profileName: profile.slug,
      commonName: certRequest.commonName || ""
    };
  };

  const $processSelfSignedRequest = async (
    certificateRequestInput: {
      commonName?: string;
      keyUsages?: CertKeyUsageType[];
      extendedKeyUsages?: CertExtendedKeyUsageType[];
      altNames?: TAltNameEntry[];
      validity: { ttl: string };
      notBefore?: Date;
      notAfter?: Date;
      signatureAlgorithm?: string;
      keyAlgorithm?: string;
      organization?: string;
      organizationalUnit?: string;
      country?: string;
      state?: string;
      locality?: string;
      basicConstraints?: { isCA: boolean; pathLength?: number };
    },
    certificateRequestId: string,
    profile: NonNullable<Awaited<ReturnType<TCertificateProfileDALFactory["findByIdWithConfigs"]>>>,
    certPolicy: NonNullable<Awaited<ReturnType<TCertificatePolicyServiceFactory["getPolicyById"]>>>,
    applicationId?: string | null,
    customExtensions?: TResolvedCustomExtension[]
  ): Promise<TCertificateIssuanceResponse> => {
    const effectiveSignatureAlgorithm = certificateRequestInput.signatureAlgorithm as
      | CertSignatureAlgorithm
      | undefined;
    const effectiveKeyAlgorithm = certificateRequestInput.keyAlgorithm as CertKeyAlgorithm | undefined;

    const effectiveAlgorithms = getEffectiveAlgorithms(
      effectiveSignatureAlgorithm,
      effectiveKeyAlgorithm,
      undefined,
      undefined,
      { isSelfSigned: true }
    );
    const prepared = await prepareSelfSignedCertificate({
      certificateRequest: certificateRequestInput,
      policy: certPolicy,
      projectId: profile.projectId,
      effectiveAlgorithms,
      kmsDataKeyService,
      kmsKeyService,
      customExtensions
    });
    const effectiveApiConfig = await resolveEffectiveApiConfig({
      applicationId: applicationId ?? undefined,
      profileId: profile.id,
      profileApiConfig: profile.apiConfig,
      pkiApplicationProfileDAL,
      apiEnrollmentConfigDAL
    });

    const result = await certificateDAL.transaction(async (tx) => {
      const processResult = await $persistSelfSignedCertificate({
        prepared,
        certificateRequest: certificateRequestInput,
        profile,
        effectiveAlgorithms,
        customExtensions,
        tx
      });

      await certificateRequestDAL.updateById(
        certificateRequestId,
        {
          status: CertificateRequestStatus.ISSUED,
          certificateId: processResult.certificateData.id
        },
        tx
      );

      // Copy metadata from cert request to newly issued cert
      await copyMetadataFromRequestToCertificate(resourceMetadataDAL, {
        certificateRequestId,
        certificateId: processResult.certificateData.id,
        tx
      });

      const finalRenewBeforeDays = calculateFinalRenewBeforeDays(
        { apiConfig: effectiveApiConfig },
        certificateRequestInput.validity.ttl,
        processResult.selfSignedResult.notAfter
      );

      if (finalRenewBeforeDays !== undefined) {
        await certificateDAL.updateById(
          processResult.certificateData.id,
          {
            renewBeforeDays: finalRenewBeforeDays
          },
          tx
        );
      }

      if (applicationId) {
        await certificateDAL.updateById(processResult.certificateData.id, { applicationId }, tx);
      }

      await $emitIssuanceAlert(
        {
          certificateId: processResult.certificateData.id,
          projectId: profile.projectId,
          orgId: profile.project?.orgId,
          applicationId
        },
        tx
      );

      return processResult;
    });

    const { selfSignedResult, certificateData } = result;

    await $queueIssuanceAlert(certificateData.id, profile.projectId, applicationId);

    if (certificateData.id && applicationId) {
      await queueCertificateFilterReconcile(certificateData.id, applicationId, pkiSyncQueue);
    }

    const subjectCommonName =
      (selfSignedResult.certificateSubject.common_name as string) ||
      certificateRequestInput.commonName ||
      "Self-signed Certificate";

    return {
      status: CertificateRequestStatus.ISSUED,
      certificate: selfSignedResult.certificate.toString("utf8"),
      issuingCaCertificate: "",
      certificateChain: selfSignedResult.certificate.toString("utf8"),
      privateKey: selfSignedResult.privateKey.toString("utf8"),
      serialNumber: selfSignedResult.serialNumber,
      certificateId: certificateData.id,
      certificateRequestId,
      projectId: profile.projectId,
      profileName: profile.slug,
      commonName: subjectCommonName
    };
  };

  const $processCASignedRequest = async (
    certificateRequestInput: {
      commonName?: string;
      keyUsages?: CertKeyUsageType[];
      extendedKeyUsages?: CertExtendedKeyUsageType[];
      altNames?: TAltNameEntry[];
      validity: { ttl: string };
      notBefore?: Date;
      notAfter?: Date;
      signatureAlgorithm?: string;
      keyAlgorithm?: string;
      organization?: string;
      organizationalUnit?: string;
      country?: string;
      state?: string;
      locality?: string;
      domainComponents?: string[];
      basicConstraints?: { isCA: boolean; pathLength?: number };
    },
    certificateRequestId: string,
    profile: NonNullable<Awaited<ReturnType<TCertificateProfileDALFactory["findByIdWithConfigs"]>>>,
    certPolicy: NonNullable<Awaited<ReturnType<TCertificatePolicyServiceFactory["getPolicyById"]>>>,
    applicationId?: string | null,
    customExtensions?: TResolvedCustomExtension[]
  ): Promise<TCertificateIssuanceResponse> => {
    if (!profile.caId) {
      throw profileHasNoCaError(profile.slug);
    }

    const ca = await certificateAuthorityDAL.findByIdWithAssociatedCa(profile.caId);

    assertCaInProfileProject(ca, profile);

    validateCaSupport(ca, "direct certificate issuance");
    validateAlgorithmCompatibility(ca, certPolicy);

    const effectiveSignatureAlgorithm = certificateRequestInput.signatureAlgorithm as
      | CertSignatureAlgorithm
      | undefined;
    const effectiveKeyAlgorithm = certificateRequestInput.keyAlgorithm as CertKeyAlgorithm | undefined;

    const certificateSubject = buildCertificateSubjectFromTemplate(certificateRequestInput, certPolicy?.subject);
    const subjectAlternativeNames = buildSubjectAlternativeNamesFromTemplate(
      { commonName: certificateRequestInput.commonName, subjectAlternativeNames: certificateRequestInput.altNames },
      certPolicy?.sans
    );

    const effectiveApiConfig = await resolveEffectiveApiConfig({
      applicationId: applicationId ?? undefined,
      profileId: profile.id,
      profileApiConfig: profile.apiConfig,
      pkiApplicationProfileDAL,
      apiEnrollmentConfigDAL
    });

    const $recordIssuance = async (certificateRecord: TCertificates, tx: Knex) => {
      const finalRenewBeforeDays = calculateFinalRenewBeforeDays(
        { apiConfig: effectiveApiConfig },
        certificateRequestInput.validity.ttl,
        new Date(certificateRecord.notAfter)
      );

      const updateData: { profileId: string; renewBeforeDays?: number; applicationId?: string } = {
        profileId: profile.id
      };
      if (finalRenewBeforeDays !== undefined) {
        updateData.renewBeforeDays = finalRenewBeforeDays;
      }
      if (applicationId) {
        updateData.applicationId = applicationId;
      }
      await certificateDAL.updateById(certificateRecord.id, updateData, tx);

      await certificateRequestDAL.updateById(
        certificateRequestId,
        {
          status: CertificateRequestStatus.ISSUED,
          certificateId: certificateRecord.id
        },
        tx
      );

      // Copy metadata from cert request to newly issued cert
      await copyMetadataFromRequestToCertificate(resourceMetadataDAL, {
        certificateRequestId,
        certificateId: certificateRecord.id,
        tx
      });

      await $emitIssuanceAlert(
        {
          certificateId: certificateRecord.id,
          projectId: profile.projectId,
          orgId: profile.project?.orgId,
          applicationId
        },
        tx
      );
    };

    const persisted: { cert?: TCertificates } = {};
    const { certificate, certificateChain, issuingCaCertificate, privateKey, serialNumber } =
      await internalCaService.issueCertFromCa({
        caId: ca.id,
        friendlyName: certificateSubject.common_name || "Certificate",
        commonName: certificateSubject.common_name || "",
        altNames: subjectAlternativeNames,
        altNameEntries: certificateRequestInput.altNames,
        ttl: certificateRequestInput.validity.ttl,
        keyUsages: convertKeyUsageArrayToLegacy(certificateRequestInput.keyUsages) || [],
        extendedKeyUsages: convertExtendedKeyUsageArrayToLegacy(certificateRequestInput.extendedKeyUsages) || [],
        notBefore: normalizeDateForApi(certificateRequestInput.notBefore),
        notAfter: normalizeDateForApi(certificateRequestInput.notAfter),
        signatureAlgorithm: effectiveSignatureAlgorithm,
        keyAlgorithm: effectiveKeyAlgorithm,
        customExtensions,
        actor: undefined,
        isFromProfile: true,
        internal: true,
        organization: certificateRequestInput.organization,
        country: certificateRequestInput.country,
        state: certificateRequestInput.state,
        locality: certificateRequestInput.locality,
        ou: certificateRequestInput.organizationalUnit,
        domainComponents: certificateRequestInput.domainComponents,
        basicConstraints: certificateRequestInput.basicConstraints,
        pathLength: certificateRequestInput.basicConstraints?.pathLength,
        onPersisted: async (certificateRecord, tx) => {
          persisted.cert = certificateRecord;
          await $recordIssuance(certificateRecord, tx);
        }
      });
    const { cert } = persisted;
    if (!cert) {
      throw new NotFoundError({ message: "Certificate was issued but could not be found in database" });
    }

    const finalCertificateChain = bufferToString(certificateChain);

    await $queueIssuanceAlert(cert.id, profile.projectId, applicationId);

    if (cert.id && applicationId) {
      await queueCertificateFilterReconcile(cert.id, applicationId, pkiSyncQueue);
    }

    return {
      status: CertificateRequestStatus.ISSUED,
      certificate: bufferToString(certificate),
      issuingCaCertificate: bufferToString(issuingCaCertificate),
      certificateChain: finalCertificateChain,
      privateKey: bufferToString(privateKey),
      serialNumber,
      certificateId: cert.id,
      certificateRequestId,
      projectId: profile.projectId,
      profileName: profile.slug,
      commonName: cert.commonName || ""
    };
  };

  const issueCertificate = async (
    certificateRequestId: string,
    approvedRenewalOfCertificateId?: string
  ): Promise<TCertificateIssuanceResponse> => {
    // Approval sets the request PENDING just before this runs, and a lagging replica would still show it awaiting
    // approval.
    const certRequest = await certificateRequestDAL.findById(certificateRequestId, certificateDAL.primaryNode());
    if (!certRequest) {
      throw new NotFoundError({ message: `Certificate request with ID '${certificateRequestId}' not found` });
    }

    if (certRequest.status !== CertificateRequestStatus.PENDING) {
      throw new BadRequestError({
        message: `Certificate request is not in pending issuance state. Current status: ${certRequest.status}`
      });
    }

    const { profileId } = certRequest;
    if (!profileId) {
      throw new BadRequestError({ message: "Certificate request is missing profile ID" });
    }
    const { ttl: storedTtl } = certRequest;
    const altNames = certRequest.altNames as TAltNameEntry[] | null;
    // A Microsoft Autoenrollment renewal held before its approval request named the renewed certificate names it only
    // on the certificate request.
    const renewalOfCertificateId = approvedRenewalOfCertificateId ?? certRequest.renewedFromCertificateId ?? undefined;

    await certificateRequestDAL.updateById(certificateRequestId, {
      status: CertificateRequestStatus.PENDING
    });

    try {
      // Deleting or revoking a certificate doesn't cancel a re-enrollment of it waiting for approval.
      if (renewalOfCertificateId) {
        const original = await certificateDAL.findById(renewalOfCertificateId, certificateDAL.primaryNode());
        if (original) {
          assertCertificateNotDeleted(original);
          assertCertificateNotRevoked(original);
        }
      }

      const enrollmentType = (certRequest.enrollmentType as EnrollmentType) || EnrollmentType.API;
      const targetProfile = await $getProfile(profileId);

      await enrollmentPreSignHooks?.[enrollmentType]?.(certRequest);

      const externalCaResult = await $processExternalCARequest(
        certRequest,
        certificateRequestId,
        targetProfile,
        altNames,
        storedTtl || undefined,
        renewalOfCertificateId
      );
      if (externalCaResult) {
        return externalCaResult;
      }

      // A dated request is signed now, so its TTL is measured now and any TTL stored at submission is ignored; that
      // keeps the renewal threshold in line with the certificate actually issued.
      let ttl = storedTtl;
      if (certRequest.notAfter) {
        const requestedNotAfter = new Date(certRequest.notAfter);
        if (requestedNotAfter.getTime() <= Date.now()) {
          throw new BadRequestError({
            message: `The requested end date (notAfter, ${requestedNotAfter.toISOString()}) passed while the request was waiting for approval, so no certificate was issued. Submit a new request with a later notAfter.`
          });
        }
        ttl = ttlFromValidityDates({ notBefore: certRequest.notBefore, notAfter: requestedNotAfter });
      }

      if (!ttl) {
        throw new BadRequestError({ message: "Certificate request is missing TTL" });
      }

      if (certRequest.csr) {
        return await $processCSRSigningRequest(
          certRequest,
          certificateRequestId,
          profileId,
          ttl,
          renewalOfCertificateId
        );
      }

      const basicConstraints = certRequest.basicConstraints as { isCA: boolean; pathLength?: number } | null;
      const certificateRequestInput = {
        commonName: certRequest.commonName || undefined,
        domainComponents: certRequest.domainComponents ? certRequest.domainComponents.split(",") : undefined,
        keyUsages: certRequest.keyUsages as CertKeyUsageType[] | undefined,
        extendedKeyUsages: certRequest.extendedKeyUsages as CertExtendedKeyUsageType[] | undefined,
        altNames: altNames || undefined,
        validity: { ttl },
        notBefore: certRequest.notBefore || undefined,
        // As in the CSR branch: with only notBefore, fix the end now so the policy checks the span that gets signed.
        notAfter: certRequest.notAfter || (certRequest.notBefore ? new Date(Date.now() + ms(ttl)) : undefined),
        signatureAlgorithm: certRequest.signatureAlgorithm || undefined,
        keyAlgorithm: certRequest.keyAlgorithm || undefined,
        organization: certRequest.organization || undefined,
        organizationalUnit: certRequest.organizationalUnit || undefined,
        country: certRequest.country || undefined,
        state: certRequest.state || undefined,
        locality: certRequest.locality || undefined,
        basicConstraints: basicConstraints || undefined,
        customExtensions: toRequestCustomExtensions(certRequest.customExtensions)
      };

      // Validate against certificate policy
      // The policy refuses a TTL alongside dates, and the signer uses notAfter over the TTL, so a dated request is
      // checked against its dates alone, as the CSR branch does.
      const mappedCertificateRequest = mapEnumsForValidation({
        ...certificateRequestInput,
        validity: certificateRequestInput.notAfter ? undefined : certificateRequestInput.validity,
        subjectAlternativeNames: certificateRequestInput.altNames
      });

      const certPolicy = await certificatePolicyService.getPolicyById({
        actor: undefined,
        policyId: targetProfile.certificatePolicyId,
        internal: true
      });

      const validationResult = await certificatePolicyService.validateCertificateRequest(
        targetProfile.certificatePolicyId,
        mappedCertificateRequest
      );

      const policyViolations = [
        ...validationResult.errors,
        ...findMissingPolicyAlgorithmViolations(
          certPolicy,
          {
            keyAlgorithm: certificateRequestInput.keyAlgorithm,
            signatureAlgorithm: certificateRequestInput.signatureAlgorithm
          },
          { isStoredRequest: true }
        )
      ];

      if (policyViolations.length > 0) {
        throw new BadRequestError({
          message: describePolicyViolations(policyViolations)
        });
      }

      // Re-checked here as well as at submit: an approval can land days later, so the count compared
      // against at submit says nothing about current usage. Not pushed into certificateDAL.create,
      // which would also gate discovery and renewal writes.
      const { quotaOrgId, isNewQuotaKey, isWildcard } = await assertCertificateQuotaForProject({
        projectId: targetProfile.projectId,
        commonName: certificateRequestInput.commonName,
        altNames: (altNames ?? []).map((san) => san.value).join(","),
        deps: { projectDAL, licenseService, certManagerService, keyStore },
        isApprovedRequest: true
      });
      await $assertApprovedRequestWithinApplicationLimit({
        projectId: targetProfile.projectId,
        applicationId: certRequest.applicationId,
        profileId: targetProfile.id,
        renewalOfCertificateId
      });

      const issuerType = targetProfile?.issuerType || (targetProfile?.caId ? IssuerType.CA : IssuerType.SELF_SIGNED);

      const issuanceResult =
        issuerType === IssuerType.SELF_SIGNED
          ? await $processSelfSignedRequest(
              certificateRequestInput,
              certificateRequestId,
              targetProfile,
              certPolicy,
              certRequest.applicationId,
              validationResult.resolvedCustomExtensions
            )
          : await $processCASignedRequest(
              certificateRequestInput,
              certificateRequestId,
              targetProfile,
              certPolicy,
              certRequest.applicationId,
              validationResult.resolvedCustomExtensions
            );

      if (isNewQuotaKey) await recordNewCertificateQuotaKey(quotaOrgId, { keyStore }, isWildcard);

      return issuanceResult;
    } catch (error) {
      await certificateRequestDAL.updateById(certificateRequestId, {
        status: CertificateRequestStatus.FAILED,
        errorMessage: error instanceof Error ? error.message : String(error)
      });
      throw error;
    }
  };

  return {
    issueCertificate
  };
};
