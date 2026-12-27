import * as x509 from "@peculiar/x509";
import {
  calculateJwkThumbprint,
  errors,
  flattenedVerify,
  FlattenedVerifyResult,
  importJWK,
  JWSHeaderParameters
} from "jose";
import { Knex } from "knex";
import { z, ZodError } from "zod";

import { TPkiAcmeOrders } from "@app/db/schemas";
import { TPkiAcmeAccounts } from "@app/db/schemas/pki-acme-accounts";
import { TPkiAcmeAuths } from "@app/db/schemas/pki-acme-auths";
import { TCertManagerService } from "@app/domains/certificates/cert-manager/ce/module";
import { TKmsDataKeyService, TKmsKeyService } from "@app/domains/platform/kms-core/ce/module";
import { TLicenseService } from "@app/domains/platform/license/ce/module";
import { KeyStorePrefixes, KeyStoreTtls, TKeyStoreFactory } from "@app/keystore/keystore";
import { ActorType } from "@app/lib/auth/actor-types";
import { extractAlgorithmsFromCSR, parseCsr } from "@app/lib/certificates/csr";
import { getConfig } from "@app/lib/config/env";
import { crypto } from "@app/lib/crypto/cryptography";
import { BadRequestError, NotFoundError } from "@app/lib/errors";
import { isPrivateIp } from "@app/lib/ip/ipRange";
import { logger } from "@app/lib/logger";
import { getResourceLimits } from "@app/lib/resource-limits";
import { TApprovalPolicyDALFactory } from "@app/services/approval-policy/approval-policy-dal";
import { TApprovalPolicyServiceFactory } from "@app/services/approval-policy/approval-policy-service";
import { TCaKeySourceServiceFactory } from "@app/services/certificate-authority/ca-key-source/ca-key-source-service";
import { TCertificateAuthorityDALFactory } from "@app/services/certificate-authority/certificate-authority-dal";
import { CaCapability, CaType } from "@app/services/certificate-authority/certificate-authority-enums";
import { assertCaInProfileProject } from "@app/services/certificate-authority/certificate-authority-fns";
import {
  caSignsCsrAsSent,
  caSupportsCapability,
  CERTIFICATE_AUTHORITIES_TYPE_MAP
} from "@app/services/certificate-authority/certificate-authority-maps";
import {
  TCertificateIssuanceQueueFactory,
  TIssueCertificateFromProfileJobData
} from "@app/services/certificate-authority/certificate-issuance-queue";
import { ACME_SAN_TYPES, CertificateIssuanceOperation } from "@app/services/certificate-common/certificate-constants";
import {
  assertCsrKeyIssuable,
  extractCertificateRequestFromCSR,
  extractCsrEncodedNames
} from "@app/services/certificate-common/certificate-csr-utils";
import { withAsciiDomainComponents } from "@app/services/certificate-common/certificate-idn-fns";
import {
  recordCertificateIssuanceFailure,
  tagErrorWithCertificateRequest
} from "@app/services/certificate-common/certificate-issuance-audit-fns";
import {
  ProfileDefaultSignatureAlgorithmError,
  resolveCsrSigningAlgorithm
} from "@app/services/certificate-common/certificate-issuance-utils";
import { assertPendingCertificateRequestsLimit } from "@app/services/certificate-common/certificate-quota-fns";
import {
  assertSignatureOnlyKeyUsages,
  validateCertificateRequestLicense
} from "@app/services/certificate-common/certificate-utils";
import { TCertificatePolicyDALFactory } from "@app/services/certificate-policy/certificate-policy-dal";
import { joinPolicyViolations } from "@app/services/certificate-policy/certificate-policy-fns";
import { TCertificatePolicyServiceFactory } from "@app/services/certificate-policy/certificate-policy-service";
import { TEncodedRequestNames } from "@app/services/certificate-policy/certificate-policy-types";
import { TCertificateProfileDALFactory } from "@app/services/certificate-profile/certificate-profile-dal";
import {
  EnrollmentType,
  TCertificateProfileWithConfigs
} from "@app/services/certificate-profile/certificate-profile-types";
import {
  holdCertificateRequestForApproval,
  matchCertificateRequestApprovalPolicy
} from "@app/services/certificate-request/certificate-request-approval-fns";
import { TCertificateRequestDALFactory } from "@app/services/certificate-request/certificate-request-dal";
import { TCertificateRequestServiceFactory } from "@app/services/certificate-request/certificate-request-service";
import { CertificateRequestStatus } from "@app/services/certificate-request/certificate-request-types";
import {
  applyCommonNameDefaultSan,
  applyProfileDefaults,
  resolveEffectiveTtl
} from "@app/services/certificate-v3/certificate-v3-fns";
import { TCertificateV3ServiceFactory } from "@app/services/certificate-v3/certificate-v3-service";
import { TCertificateBodyDALFactory } from "@app/services/certificate/certificate-body-dal";
import { TCertificateDALFactory } from "@app/services/certificate/certificate-dal";
import { assertCertificateMaterialAvailable } from "@app/services/certificate/certificate-fns";
import { CertKeyAlgorithm, CertSubjectAlternativeNameType } from "@app/services/certificate/certificate-types";
import { TAcmeEnrollmentConfigDALFactory } from "@app/services/enrollment-config/acme-enrollment-config-dal";
import { TPkiApplicationDALFactory } from "@app/services/pki-application/pki-application-dal";
import { TPkiApplicationProfileDALFactory } from "@app/services/pki-application/pki-application-profile-dal";
import { TProjectDALFactory } from "@app/services/project/project-dal";

import { AuditLogInfo, EventType, TAuditLogServiceFactory } from "../audit-log/audit-log-types";
import { TPkiAcmeAccountDALFactory } from "./pki-acme-account-dal";
import { TPkiAcmeAuthDALFactory } from "./pki-acme-auth-dal";
import { TPkiAcmeChallengeDALFactory } from "./pki-acme-challenge-dal";
import {
  AcmeAccountDoesNotExistError,
  AcmeBadCSRError,
  AcmeBadNonceError,
  AcmeBadPublicKeyError,
  AcmeError,
  AcmeExternalAccountRequiredError,
  AcmeMalformedError,
  AcmeOrderNotReadyError,
  AcmeRateLimitedError,
  AcmeServerInternalError,
  AcmeUnauthorizedError,
  AcmeUnsupportedIdentifierError
} from "./pki-acme-errors";
import { buildUrl, extractAccountIdFromKid, validateDnsIdentifier, validateIpIdentifier } from "./pki-acme-fns";
import { TPkiAcmeOrderAuthDALFactory } from "./pki-acme-order-auth-dal";
import { TPkiAcmeOrderDALFactory } from "./pki-acme-order-dal";
import { TPkiAcmeQueueServiceFactory } from "./pki-acme-queue";
import {
  AcmeAuthStatus,
  AcmeChallengeStatus,
  AcmeChallengeType,
  AcmeIdentifierType,
  AcmeOrderStatus,
  CreateAcmeAccountBodySchema,
  ProtectedHeaderSchema
} from "./pki-acme-schemas";
import {
  TAcmeOrderResource,
  TAcmeResponse,
  TAuthenciatedJwsPayload,
  TCreateAcmeAccountPayload,
  TCreateAcmeAccountResponse,
  TCreateAcmeOrderPayload,
  TDeactivateAcmeAccountPayload,
  TDeactivateAcmeAccountResponse,
  TFinalizeAcmeOrderPayload,
  TGetAcmeAuthorizationResponse,
  TGetAcmeDirectoryResponse,
  TJwsPayload,
  TListAcmeOrdersResponse,
  TPkiAcmeChallengeServiceFactory,
  TPkiAcmeServiceFactory,
  TRawJwsPayload,
  TRespondToAcmeChallengeResponse
} from "./pki-acme-types";

/**
 * How long an order may sit in `processing` before reconciliation treats the issuance attempt as
 * abandoned. Finalization claims the order, signs outside of any transaction, then records the
 * outcome, so a crash in between leaves the order in `processing` with nothing to resolve it.
 *
 * This has to exceed the worst case of every issuance path, because an attempt that outlives it gets
 * resolved while it is still legitimately in flight. The binding constraint is the async external-CA
 * path: `queueCertificateIssuance` gives AWS ACM Public CA `attempts: 30` with a fixed 60s backoff
 * (~30 minutes) and the certificate request stays PENDING for that entire window. Reaping earlier
 * would fail the request mid-issuance, and the queue's later `attachCertificate` would then no-op
 * because the row is no longer in an attachable status, stranding a certificate that AWS did issue.
 * Keep this above the queue's retry budget in `certificate-issuance-queue.ts` if that changes.
 */
const STALE_PROCESSING_ORDER_TIMEOUT_MS = 60 * 60 * 1000;

const assertAcmeCaSupportsCustomExtensions = (caType: CaType, count: number): void => {
  if (!count || caSupportsCapability(caType, CaCapability.CUSTOM_EXTENSIONS)) return;

  throw new AcmeBadCSRError({
    message: `Invalid CSR: ${CERTIFICATE_AUTHORITIES_TYPE_MAP[caType] ?? caType} certificate authorities cannot carry custom extensions, but this request resolved ${count} of them.`
  });
};

type TPkiAcmeServiceFactoryDep = {
  projectDAL: Pick<TProjectDALFactory, "findOne" | "findById">;
  certificateAuthorityDAL: Pick<TCertificateAuthorityDALFactory, "findByIdWithAssociatedCa">;
  certificateProfileDAL: Pick<TCertificateProfileDALFactory, "findByIdWithOwnerOrgId" | "findByIdWithConfigs">;
  certificateBodyDAL: Pick<TCertificateBodyDALFactory, "findOne" | "create">;
  certificateDAL: Pick<TCertificateDALFactory, "findById" | "countByApplication" | "countByProfileWithoutApplication">;
  certificatePolicyDAL: Pick<TCertificatePolicyDALFactory, "findById">;
  acmeAccountDAL: Pick<
    TPkiAcmeAccountDALFactory,
    | "findByProjectIdAndAccountId"
    | "findByProfileIdAndPublicKeyThumbprintAndAlg"
    | "findApplicationProfileId"
    | "findApplicationIdByJunctionId"
    | "create"
  >;
  acmeOrderDAL: Pick<
    TPkiAcmeOrderDALFactory,
    | "findById"
    | "create"
    | "transaction"
    | "updateById"
    | "findByAccountAndOrderIdWithAuthorizations"
    | "findByIdForFinalization"
    | "findWithCertificateRequestForSync"
    | "listByAccountId"
  >;
  acmeAuthDAL: Pick<TPkiAcmeAuthDALFactory, "create" | "findByAccountIdAndAuthIdWithChallenges">;
  acmeOrderAuthDAL: Pick<TPkiAcmeOrderAuthDALFactory, "insertMany">;
  acmeChallengeDAL: Pick<
    TPkiAcmeChallengeDALFactory,
    "create" | "transaction" | "updateById" | "findByAccountAuthAndChallengeId" | "findByIdForChallengeValidation"
  >;
  keyStore: Pick<TKeyStoreFactory, "getItem" | "setItemWithExpiry" | "deleteItem">;
  licenseService: TLicenseService;
  certManagerService: TCertManagerService;
  kmsDataKeyService: TKmsDataKeyService;
  kmsKeyService: TKmsKeyService;
  certificateV3Service: Pick<TCertificateV3ServiceFactory, "signCertificateFromProfile">;
  caKeySourceService: Pick<TCaKeySourceServiceFactory, "getRequiredSignatureAlgorithm">;
  certificatePolicyService: Pick<TCertificatePolicyServiceFactory, "validateCertificateRequest">;
  certificateRequestService: Pick<TCertificateRequestServiceFactory, "createCertificateRequest">;
  certificateIssuanceQueue: Pick<TCertificateIssuanceQueueFactory, "queueCertificateIssuance">;
  acmeChallengeService: Pick<TPkiAcmeChallengeServiceFactory, "markChallengeAsReady">;
  pkiAcmeQueueService: Pick<TPkiAcmeQueueServiceFactory, "queueChallengeValidation">;
  auditLogService: Pick<TAuditLogServiceFactory, "createAuditLog" | "createCollapsedAuditLog">;
  approvalPolicyDAL: Pick<TApprovalPolicyDALFactory, "findByProjectId" | "findStepsByPolicyId">;
  approvalPolicyService: Pick<TApprovalPolicyServiceFactory, "createRequestFromPolicy" | "matchPolicy">;
  certificateRequestDAL: Pick<
    TCertificateRequestDALFactory,
    "create" | "updateById" | "transitionFromPending" | "countPendingInOrgTree"
  >;
  pkiApplicationProfileDAL: Pick<TPkiApplicationProfileDALFactory, "findOneByApplicationAndProfile" | "primaryNode">;
  pkiApplicationDAL: Pick<TPkiApplicationDALFactory, "findById">;
  acmeEnrollmentConfigDAL: Pick<TAcmeEnrollmentConfigDALFactory, "findById">;
};

export const pkiAcmeServiceFactory = ({
  projectDAL,
  certificateAuthorityDAL,
  certificateProfileDAL,
  certificateBodyDAL,
  certificateDAL,
  certificatePolicyDAL,
  acmeAccountDAL,
  acmeOrderDAL,
  acmeAuthDAL,
  acmeOrderAuthDAL,
  acmeChallengeDAL,
  keyStore,
  licenseService,
  certManagerService,
  kmsDataKeyService,
  kmsKeyService,
  certificateV3Service,
  caKeySourceService,
  certificatePolicyService,
  certificateRequestService,
  certificateIssuanceQueue,
  acmeChallengeService,
  pkiAcmeQueueService,
  auditLogService,
  approvalPolicyDAL,
  approvalPolicyService,
  certificateRequestDAL,
  pkiApplicationProfileDAL,
  pkiApplicationDAL,
  acmeEnrollmentConfigDAL
}: TPkiAcmeServiceFactoryDep): TPkiAcmeServiceFactory => {
  const validateAcmeProfile = async (
    profileId: string,
    applicationId?: string
  ): Promise<TCertificateProfileWithConfigs> => {
    const profile = await certificateProfileDAL.findByIdWithConfigs(profileId);
    if (!profile) {
      throw new NotFoundError({ message: "Certificate profile not found" });
    }
    if (!applicationId && profile.enrollmentType !== EnrollmentType.ACME) {
      throw new NotFoundError({ message: "Certificate profile is not configured for ACME enrollment" });
    }
    return profile;
  };

  const resolveApplicationIdFromAccount = async (profileId: string, accountId: string): Promise<string | undefined> => {
    const account = await acmeAccountDAL.findByProjectIdAndAccountId(profileId, accountId);
    const accountApplicationProfileId = (account as { applicationProfileId?: string | null } | null)
      ?.applicationProfileId;
    if (!accountApplicationProfileId) {
      return undefined;
    }
    const applicationId = await acmeAccountDAL.findApplicationIdByJunctionId(accountApplicationProfileId);
    return applicationId ?? undefined;
  };

  const findApplicationAcmeConfig = async (applicationId: string, profileId: string, tx?: Knex) => {
    const junctionRow = await pkiApplicationProfileDAL.findOneByApplicationAndProfile(applicationId, profileId, tx);
    const acmeConfig = junctionRow?.acmeConfigId
      ? await acmeEnrollmentConfigDAL.findById(junctionRow.acmeConfigId, tx)
      : null;
    return { junctionRow, acmeConfig };
  };

  // Reads the primary, so a request right after an admin clears enrollment can't pass on a lagging replica.
  const getEnabledApplicationAcmeConfig = async (applicationId: string, profileId: string) => {
    const { acmeConfig } = await findApplicationAcmeConfig(
      applicationId,
      profileId,
      pkiApplicationProfileDAL.primaryNode()
    );
    if (!acmeConfig) {
      throw new AcmeUnauthorizedError({ message: "ACME enrollment is not enabled for this application" });
    }
    return acmeConfig;
  };

  const validateJwsPayload = async <
    TSchema extends z.ZodSchema<unknown> | undefined = undefined,
    T = TSchema extends z.ZodSchema<infer R> ? R : string
  >({
    url,
    rawJwsPayload,
    getJWK,
    schema
  }: {
    url: URL;
    rawJwsPayload: TRawJwsPayload;
    getJWK: (protectedHeader: JWSHeaderParameters) => Promise<JsonWebKey>;
    schema?: TSchema;
  }): Promise<TJwsPayload<T>> => {
    let result: FlattenedVerifyResult;
    try {
      result = await flattenedVerify(rawJwsPayload, async (protectedHeader: JWSHeaderParameters | undefined) => {
        if (protectedHeader === undefined) {
          throw new AcmeMalformedError({ message: "Protected header is required" });
        }
        const jwk = await getJWK(protectedHeader);
        const key = await importJWK(jwk, protectedHeader.alg);
        return key;
      });
    } catch (error) {
      if (error instanceof AcmeError) {
        throw error;
      }
      if (error instanceof ZodError) {
        throw new AcmeMalformedError({ message: `Invalid JWS payload: ${error.message}` });
      }
      if (error instanceof errors.JWSSignatureVerificationFailed) {
        throw new AcmeBadPublicKeyError({ message: "Invalid JWS payload" });
      }
      logger.error(error, "Unexpected error while verifying JWS payload");
      throw new AcmeMalformedError({ message: "Failed to verify JWS payload" });
    }
    const { protectedHeader: rawProtectedHeader, payload: rawPayload } = result;
    try {
      const protectedHeader = ProtectedHeaderSchema.parse(rawProtectedHeader);
      if (protectedHeader.jwk && protectedHeader.kid) {
        throw new AcmeMalformedError({ message: "Both JWK and KID are provided in the protected header" });
      }
      const parsedUrl = (() => {
        try {
          return new URL(protectedHeader.url);
        } catch (error) {
          throw new AcmeMalformedError({ message: "Invalid URL in the protected header" });
        }
      })();
      // Validate the URL
      if (parsedUrl.href !== url.href) {
        throw new AcmeMalformedError({ message: "URL mismatch in the protected header" });
      }
      // Consume the nonce
      if (!protectedHeader.nonce) {
        throw new AcmeMalformedError({ message: "Nonce is required in the protected header" });
      }
      const deleted = await keyStore.deleteItem(KeyStorePrefixes.PkiAcmeNonce(protectedHeader.nonce));
      if (deleted !== 1) {
        throw new AcmeBadNonceError({ message: "Invalid nonce" });
      }

      // Parse the payload
      const decoder = new TextDecoder();
      const textPayload = decoder.decode(rawPayload);
      const payload = schema ? schema.parse(JSON.parse(textPayload)) : textPayload;
      return {
        protectedHeader,
        payload: payload as T
      };
    } catch (error) {
      if (error instanceof AcmeError) {
        throw error;
      }
      if (error instanceof ZodError) {
        throw new AcmeMalformedError({ message: `Invalid JWS payload: ${error.message}` });
      }
      logger.error(error, "Unexpected error while parsing JWS payload");
      throw new AcmeMalformedError({ message: "Failed to verify JWS payload" });
    }
  };

  const validateNewAccountJwsPayload = ({
    url,
    rawJwsPayload
  }: {
    url: URL;
    rawJwsPayload: TRawJwsPayload;
  }): Promise<TJwsPayload<TCreateAcmeAccountPayload>> => {
    return validateJwsPayload({
      url,
      rawJwsPayload,
      getJWK: async (protectedHeader) => {
        if (!protectedHeader.jwk) {
          throw new AcmeMalformedError({ message: "JWK is required in the protected header" });
        }
        return protectedHeader.jwk as unknown as JsonWebKey;
      },
      schema: CreateAcmeAccountBodySchema
    });
  };

  const validateExistingAccountJwsPayload = async <
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    TSchema extends z.ZodSchema<any> | undefined = undefined,
    T = TSchema extends z.ZodSchema<infer R> ? R : string
  >({
    url,
    profileId,
    rawJwsPayload,
    schema,
    expectedAccountId
  }: {
    url: URL;
    profileId: string;
    rawJwsPayload: TRawJwsPayload;
    schema?: TSchema;
    expectedAccountId?: string;
  }): Promise<TAuthenciatedJwsPayload<T>> => {
    const profile = await certificateProfileDAL.findByIdWithConfigs(profileId);
    if (!profile) {
      throw new NotFoundError({ message: "Certificate profile not found" });
    }
    const result = await validateJwsPayload({
      url,
      rawJwsPayload,
      getJWK: async (protectedHeader) => {
        // get jwk instead of kid
        if (!protectedHeader.kid) {
          throw new AcmeMalformedError({ message: "KID is required in the protected header" });
        }
        const accountId = extractAccountIdFromKid(protectedHeader.kid, profileId);
        if (expectedAccountId && accountId !== expectedAccountId) {
          throw new AcmeAccountDoesNotExistError({ message: "ACME resource not found" });
        }
        const account = await acmeAccountDAL.findByProjectIdAndAccountId(profile.id, accountId);
        if (!account) {
          throw new AcmeAccountDoesNotExistError({ message: "ACME account not found" });
        }
        if (account.alg !== protectedHeader.alg) {
          throw new AcmeMalformedError({ message: "ACME account algorithm mismatch" });
        }
        return account.publicKey as JsonWebKey;
      },
      schema
    });
    return {
      ...result,
      accountId: extractAccountIdFromKid(result.protectedHeader.kid!, profileId),
      profileId
    };
  };

  const buildAcmeOrderResource = ({
    profileId,
    order
  }: {
    order: {
      id: string;
      status: string;
      expiresAt: Date;
      notBefore?: Date | null;
      notAfter?: Date | null;
      authorizations: {
        id: string;
        identifierType: string;
        identifierValue: string;
        wildcard?: boolean;
        expiresAt: Date;
      }[];
    };
    profileId: string;
  }): TAcmeOrderResource => {
    return {
      status: order.status,
      expires: order.expiresAt.toISOString(),
      notBefore: order.notBefore?.toISOString(),
      notAfter: order.notAfter?.toISOString(),
      identifiers: order.authorizations.map((auth) => ({
        type: auth.identifierType,
        value: auth.wildcard ? `*.${auth.identifierValue}` : auth.identifierValue
      })),
      authorizations: order.authorizations.map((auth) => buildUrl(profileId, `/authorizations/${auth.id}`)),
      finalize: buildUrl(profileId, `/orders/${order.id}/finalize`),
      certificate:
        order.status === AcmeOrderStatus.Valid ? buildUrl(profileId, `/orders/${order.id}/certificate`) : undefined
    };
  };

  const checkAndSyncAcmeOrderStatus = async ({ orderId }: { orderId: string }): Promise<TPkiAcmeOrders> => {
    const order = await acmeOrderDAL.findById(orderId);
    if (!order) {
      throw new NotFoundError({ message: "ACME order not found" });
    }
    if (order.status !== AcmeOrderStatus.Processing) {
      // We only care about processing orders, as they are the ones that have async certificate requests
      return order;
    }
    return acmeOrderDAL.transaction(async (tx) => {
      // Lock the order for syncing with async cert request
      const orderWithCertificateRequest = await acmeOrderDAL.findWithCertificateRequestForSync(orderId, tx);
      if (!orderWithCertificateRequest) {
        throw new NotFoundError({ message: "ACME order not found" });
      }
      // Check the status again after we have acquired the lock, as things may have changed since we last checked
      if (orderWithCertificateRequest.status !== AcmeOrderStatus.Processing) {
        return orderWithCertificateRequest;
      }

      // Finalization stamps `updatedAt` when it claims the order into `processing`, and nothing touches
      // the order again until it reaches a terminal state, so this measures how long the current
      // issuance attempt has been running.
      const isAttemptStale =
        Date.now() - new Date(orderWithCertificateRequest.updatedAt).getTime() > STALE_PROCESSING_ORDER_TIMEOUT_MS;

      if (!orderWithCertificateRequest.certificateRequest) {
        // Finalization claims the order before it records a certificate request, so a `processing`
        // order with no linked request means the process died in between. Issuance always writes the
        // request before it does anything irreversible, so no certificate can exist yet, which makes
        // it safe to hand the order back as `ready` for the client to retry. Only act once the
        // attempt is stale — before that this is simply an issuance still in flight.
        if (!isAttemptStale) {
          return orderWithCertificateRequest;
        }
        logger.info(
          { orderId, processingSince: orderWithCertificateRequest.updatedAt },
          `Reverting abandoned ACME order to ready [orderId=${orderId}]`
        );
        return acmeOrderDAL.updateById(orderId, { status: AcmeOrderStatus.Ready }, tx);
      }

      let newStatus: AcmeOrderStatus | undefined;
      let newCertificateId: string | undefined;
      switch (orderWithCertificateRequest.certificateRequest.status) {
        case CertificateRequestStatus.PENDING: {
          // Unlike the no-request case above, signing may already have happened here, so this cannot
          // be rolled back to `ready` without risking a duplicate certificate. Fail it instead and
          // let the client create a fresh order.
          if (!isAttemptStale) break;
          const failedRequest = await certificateRequestDAL.transitionFromPending(
            orderWithCertificateRequest.certificateRequest.id,
            CertificateRequestStatus.FAILED,
            "Certificate issuance did not complete",
            tx
          );
          // A null result means the request left PENDING between our read and this update (it was
          // issued concurrently). Leave the order alone so the next sync resolves it as valid.
          if (failedRequest) {
            logger.info(
              { orderId, certificateRequestId: orderWithCertificateRequest.certificateRequest.id },
              `Failing abandoned ACME certificate issuance [orderId=${orderId}]`
            );
            newStatus = AcmeOrderStatus.Invalid;
          }
          break;
        }
        // Both of these are legitimately long-lived — one waits on a human approver, the other on
        // external DNS validation — so they are never reaped on staleness.
        case CertificateRequestStatus.PENDING_APPROVAL:
        case CertificateRequestStatus.PENDING_VALIDATION:
          break;
        case CertificateRequestStatus.ISSUED:
          newStatus = AcmeOrderStatus.Valid;
          newCertificateId = orderWithCertificateRequest.certificateRequest.certificateId ?? undefined;
          break;
        case CertificateRequestStatus.FAILED:
          newStatus = AcmeOrderStatus.Invalid;
          break;
        default:
          throw new AcmeServerInternalError({
            message: `Invalid certificate request status: ${orderWithCertificateRequest.certificateRequest.status as string}`
          });
      }
      if (newStatus) {
        return acmeOrderDAL.updateById(orderId, { status: newStatus, certificateId: newCertificateId }, tx);
      }
      return orderWithCertificateRequest;
    });
  };

  const getAcmeDirectory = async (profileId: string, applicationId?: string): Promise<TGetAcmeDirectoryResponse> => {
    const profile = await validateAcmeProfile(profileId, applicationId);
    let skipEabBinding = profile.acmeConfig?.skipEabBinding ?? false;
    if (applicationId) {
      const { acmeConfig: junctionAcmeConfig } = await findApplicationAcmeConfig(applicationId, profile.id);
      skipEabBinding = junctionAcmeConfig?.skipEabBinding ?? false;
    }
    return {
      newNonce: buildUrl(profile.id, "/new-nonce"),
      newAccount: buildUrl(profile.id, "/new-account", applicationId),
      newOrder: buildUrl(profile.id, "/new-order"),
      meta: {
        externalAccountRequired: !skipEabBinding
      }
    };
  };

  const getAcmeNewNonce = async (profileId: string): Promise<string> => {
    const profile = await certificateProfileDAL.findByIdWithConfigs(profileId);
    if (!profile) {
      throw new NotFoundError({ message: "Certificate profile not found" });
    }
    const nonce = crypto.randomBytes(32).toString("base64url");
    const nonceKey = KeyStorePrefixes.PkiAcmeNonce(nonce);
    // TODO: read config from the profile to get the expiration time instead
    await keyStore.setItemWithExpiry(nonceKey, KeyStoreTtls.PkiAcmeNonceInSeconds, nonce);
    return nonce;
  };

  /** --------------------------------------------------------------
   * ACME Account
   * -------------------------------------------------------------- */
  const createAcmeAccount = async ({
    profileId,
    applicationId,
    alg,
    jwk,
    payload: { onlyReturnExisting, contact, externalAccountBinding },
    auditLogInfo
  }: {
    profileId: string;
    applicationId?: string;
    alg: string;
    jwk: JsonWebKey;
    payload: TCreateAcmeAccountPayload;
    auditLogInfo: AuditLogInfo;
  }): Promise<TAcmeResponse<TCreateAcmeAccountResponse>> => {
    const profile = await validateAcmeProfile(profileId, applicationId);
    const publicKeyThumbprint = await calculateJwkThumbprint(jwk, "sha256");

    const { junctionRow, acmeConfig: junctionAcmeConfig } = applicationId
      ? await findApplicationAcmeConfig(applicationId, profile.id)
      : { junctionRow: null, acmeConfig: null };
    const effectiveAcmeConfig = applicationId ? junctionAcmeConfig : (profile.acmeConfig ?? null);
    const expectedEabKid = applicationId ? junctionAcmeConfig?.id : profile.id;

    const accountApplicationProfileId = junctionRow?.id ?? null;
    const existingAccount: TPkiAcmeAccounts | null = await acmeAccountDAL.findByProfileIdAndPublicKeyThumbprintAndAlg(
      profileId,
      alg,
      publicKeyThumbprint,
      accountApplicationProfileId
    );
    if (onlyReturnExisting) {
      if (!existingAccount) {
        throw new AcmeAccountDoesNotExistError({ message: "ACME account not found" });
      }
      return {
        status: 200,
        body: {
          status: "valid",
          contact: existingAccount.emails,
          orders: buildUrl(profile.id, `/accounts/${existingAccount.id}/orders`)
        },
        headers: {
          Location: buildUrl(profile.id, `/accounts/${existingAccount.id}`),
          Link: `<${buildUrl(profile.id, "/directory")}>;rel="index"`
        }
      };
    }

    // Check if EAB is required for this profile (EAB is required by default unless skipEabBinding is true)
    const skipEabBinding = effectiveAcmeConfig?.skipEabBinding ?? false;

    // Note: We only check EAB for the new account request. This is a very special case for cert-manager.
    // There's a bug in their ACME client implementation, they don't take the account KID value they have
    // and relying on a '{"onlyReturnExisting": true}' new-account request to find out their KID value.
    // But the problem is, that new-account request doesn't come with EAB. And while the get existing account operation
    // fails, they just discard the error and proceed to request a new order. Since no KID provided, their ACME
    // client will send JWK instead. As a result, we are seeing KID not provide in header error for the new-order
    // endpoint.
    //
    // To solve the problem, we lose the check for EAB a bit for the onlyReturnExisting new account request.
    // It should be fine as we've already checked EAB when they created the account.
    // And the private key ownership indicating they are the same user.
    // ref: https://github.com/cert-manager/cert-manager/issues/7388#issuecomment-3535630925
    if (!skipEabBinding && !externalAccountBinding) {
      throw new AcmeExternalAccountRequiredError({ message: "External account binding is required" });
    }
    if (existingAccount) {
      await auditLogService.createAuditLog({
        ...auditLogInfo,
        projectId: profile.projectId,
        actor: {
          type: ActorType.ACME_PROFILE,
          metadata: {
            profileId: profile.id
          }
        },
        event: {
          type: EventType.RETRIEVE_ACME_ACCOUNT,
          metadata: {
            accountId: existingAccount.id,
            publicKeyThumbprint
          }
        }
      });

      return {
        status: 200,
        body: {
          status: "valid",
          contact: existingAccount.emails,
          orders: buildUrl(profile.id, `/accounts/${existingAccount.id}/orders`)
        },
        headers: {
          Location: buildUrl(profile.id, `/accounts/${existingAccount.id}`),
          Link: `<${buildUrl(profile.id, "/directory")}>;rel="index"`
        }
      };
    }

    if (externalAccountBinding && !skipEabBinding) {
      if (!effectiveAcmeConfig?.encryptedEabSecret) {
        throw new AcmeExternalAccountRequiredError({ message: "External account binding is not configured" });
      }
      const certificateManagerKmsId = await kmsDataKeyService.getProjectCertificateKmsKeyId(profile.projectId);
      const kmsDecryptor = await kmsKeyService.decryptWithKmsKey({
        kmsId: certificateManagerKmsId
      });
      const eabSecret = await kmsDecryptor({ cipherTextBlob: effectiveAcmeConfig.encryptedEabSecret });
      const { eabPayload, eabProtectedHeader } = await (async () => {
        try {
          const result = await flattenedVerify(externalAccountBinding, eabSecret);
          return { eabPayload: result.payload, eabProtectedHeader: result.protectedHeader };
        } catch (error) {
          if (error instanceof errors.JWSSignatureVerificationFailed) {
            throw new AcmeExternalAccountRequiredError({ message: "Invalid external account binding JWS signature" });
          }
          logger.error(error, "Unexpected error while verifying EAB JWS signature");
          throw new AcmeServerInternalError({ message: "Failed to verify EAB JWS signature" });
        }
      })();

      const { alg: eabAlg, kid: eabKid } = eabProtectedHeader!;
      if (!["HS256", "HS384", "HS512"].includes(eabAlg!)) {
        throw new AcmeExternalAccountRequiredError({
          message: "Invalid algorithm for external account binding JWS payload"
        });
      }
      // Make sure the KID in the EAB payload matches the expected scope (profile or junction)
      if (eabKid !== expectedEabKid) {
        throw new AcmeExternalAccountRequiredError({ message: "External account binding KID mismatch" });
      }

      // Make sure the URL matches the expected URL
      const url = eabProtectedHeader!.url!;
      if (url !== buildUrl(profile.id, "/new-account", applicationId)) {
        throw new AcmeExternalAccountRequiredError({ message: "External account binding URL mismatch" });
      }

      // Make sure the JWK in the EAB payload matches the one provided in the outer JWS payload
      const decoder = new TextDecoder();
      const decodedEabPayload = decoder.decode(eabPayload);
      const eabJWK = JSON.parse(decodedEabPayload) as JsonWebKey;
      const eabPayloadJwkThumbprint = await calculateJwkThumbprint(eabJWK, "sha256");
      if (eabPayloadJwkThumbprint !== publicKeyThumbprint) {
        throw new AcmeBadPublicKeyError({
          message: "External account binding public key thumbprint or algorithm mismatch"
        });
      }
    }

    const newAccount = await acmeAccountDAL.create({
      profileId: profile.id,
      applicationProfileId: accountApplicationProfileId,
      alg,
      publicKey: jwk,
      publicKeyThumbprint,
      emails: contact ?? []
    });

    await auditLogService.createAuditLog({
      ...auditLogInfo,
      projectId: profile.projectId,
      actor: {
        type: ActorType.ACME_PROFILE,
        metadata: {
          profileId: profile.id
        }
      },
      event: {
        type: EventType.CREATE_ACME_ACCOUNT,
        metadata: {
          accountId: newAccount.id,
          publicKeyThumbprint: newAccount.publicKeyThumbprint,
          emails: newAccount.emails
        }
      }
    });

    return {
      status: 201,
      body: {
        status: "valid",
        contact: newAccount.emails,
        orders: buildUrl(profile.id, `/accounts/${newAccount.id}/orders`)
      },
      headers: {
        Location: buildUrl(profile.id, `/accounts/${newAccount.id}`),
        Link: `<${buildUrl(profile.id, "/directory")}>;rel="index"`
      }
    };
  };

  const deactivateAcmeAccount = async ({
    profileId,
    accountId
  }: {
    profileId: string;
    accountId: string;
    payload?: TDeactivateAcmeAccountPayload;
  }): Promise<TAcmeResponse<TDeactivateAcmeAccountResponse>> => {
    await validateAcmeProfile(profileId);
    // FIXME: Implement ACME account deactivation
    return {
      status: 200,
      body: {
        status: "deactivated"
      },
      headers: {
        Location: buildUrl(profileId, `/accounts/${accountId}`),
        Link: `<${buildUrl(profileId, "/directory")}>;rel="index"`
      }
    };
  };

  /** --------------------------------------------------------------
   * ACME Order
   * -------------------------------------------------------------- */
  const createAcmeOrder = async ({
    profileId,
    accountId,
    payload,
    auditLogInfo
  }: {
    profileId: string;
    accountId: string;
    payload: TCreateAcmeOrderPayload;
    auditLogInfo: AuditLogInfo;
  }): Promise<TAcmeResponse<TAcmeOrderResource>> => {
    const orderAccount = await acmeAccountDAL.findByProjectIdAndAccountId(profileId, accountId);
    const orderAccountApplicationProfileId = (orderAccount as { applicationProfileId?: string | null } | null)
      ?.applicationProfileId;
    const accountApplicationId = orderAccountApplicationProfileId
      ? await acmeAccountDAL.findApplicationIdByJunctionId(orderAccountApplicationProfileId)
      : null;
    const profile = await validateAcmeProfile(profileId, accountApplicationId ?? undefined);
    let skipDnsOwnershipVerification = profile.acmeConfig?.skipDnsOwnershipVerification ?? false;
    if (accountApplicationId) {
      const junctionAcmeConfig = await getEnabledApplicationAcmeConfig(accountApplicationId, profileId);
      skipDnsOwnershipVerification = junctionAcmeConfig.skipDnsOwnershipVerification ?? false;
    }
    // TODO: check and see if we have existing orders for this account that meet the criteria
    //       if we do, return the existing order
    // TODO: check the identifiers and see if are they even allowed for this profile.
    //       if not, we may be able to reject it early with an unsupportedIdentifier error.

    // TODO: ideally, we should return an error with subproblems if we have multiple unsupported identifiers
    for (const identifier of payload.identifiers) {
      if (identifier.type === AcmeIdentifierType.DNS) {
        if (!validateDnsIdentifier(identifier.value)) {
          throw new AcmeUnsupportedIdentifierError({ message: "Invalid DNS identifier" });
        }
        const strippedValue = identifier.value.startsWith("*.") ? identifier.value.slice(2) : identifier.value;
        if (
          isPrivateIp(strippedValue) ||
          (!getConfig().isDevelopmentMode && strippedValue.toLowerCase() === "localhost")
        ) {
          throw new AcmeUnsupportedIdentifierError({ message: "Invalid DNS identifier" });
        }
      } else if (identifier.type === AcmeIdentifierType.IP) {
        if (!validateIpIdentifier(identifier.value)) {
          throw new AcmeUnsupportedIdentifierError({ message: "Invalid IP identifier" });
        }
        // Private IPs are allowed for IP identifiers only when ownership verification is skipped,
        // since HTTP-01 challenges can't reach private addresses. This is the common internal PKI use case.
        if (!skipDnsOwnershipVerification && isPrivateIp(identifier.value)) {
          throw new AcmeUnsupportedIdentifierError({
            message: "Private IP addresses are not allowed when ownership verification is enabled"
          });
        }
      } else {
        throw new AcmeUnsupportedIdentifierError({ message: "Only DNS and IP identifiers are supported" });
      }
    }

    const uniqueIdentifiers = new Set(payload.identifiers.map((id) => `${id.type}:${id.value.toLowerCase()}`));
    if (uniqueIdentifiers.size !== payload.identifiers.length) {
      throw new AcmeMalformedError({ message: "Duplicate identifiers are not permitted" });
    }

    const order = await acmeOrderDAL.transaction(async (tx) => {
      const account = (await acmeAccountDAL.findByProjectIdAndAccountId(profileId, accountId))!;
      const createdOrder = await acmeOrderDAL.create(
        {
          accountId: account.id,
          status: skipDnsOwnershipVerification ? AcmeOrderStatus.Ready : AcmeOrderStatus.Pending,
          notBefore: payload.notBefore ? new Date(payload.notBefore) : undefined,
          notAfter: payload.notAfter ? new Date(payload.notAfter) : undefined,
          // TODO: read config from the profile to get the expiration time instead
          expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000)
        },
        tx
      );
      const authorizations: TPkiAcmeAuths[] = await Promise.all(
        payload.identifiers.map(async (identifier) => {
          if (identifier.type === AcmeIdentifierType.IP) {
            if (!skipDnsOwnershipVerification && isPrivateIp(identifier.value)) {
              throw new AcmeUnsupportedIdentifierError({
                message: "Private IP addresses are not allowed when ownership verification is enabled"
              });
            }
          } else if (identifier.type === AcmeIdentifierType.DNS) {
            const stripped = identifier.value.startsWith("*.") ? identifier.value.slice(2) : identifier.value;
            if (isPrivateIp(stripped)) {
              throw new AcmeUnsupportedIdentifierError({ message: "Private IP addresses are not allowed" });
            }
          } else {
            throw new AcmeUnsupportedIdentifierError({ message: "Only DNS and IP identifiers are supported" });
          }
          const isWildcard = identifier.type === AcmeIdentifierType.DNS && identifier.value.startsWith("*.");
          const identifierValue = isWildcard ? identifier.value.slice(2) : identifier.value;

          const auth = await acmeAuthDAL.create(
            {
              accountId: account.id,
              status: skipDnsOwnershipVerification ? AcmeAuthStatus.Valid : AcmeAuthStatus.Pending,
              identifierType: identifier.type,
              identifierValue,
              wildcard: isWildcard,
              // RFC 8555 suggests a token with at least 128 bits of entropy
              // We are using 256 bits of entropy here, should be enough for now
              // ref: https://datatracker.ietf.org/doc/html/rfc8555#section-11.3
              token: crypto.randomBytes(32).toString("base64url"),
              // TODO: read config from the profile to get the expiration time instead
              expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000)
            },
            tx
          );
          if (!skipDnsOwnershipVerification) {
            let challengeTypes: AcmeChallengeType[];
            if (identifier.type === AcmeIdentifierType.IP) {
              challengeTypes = [AcmeChallengeType.HTTP_01];
            } else if (isWildcard) {
              challengeTypes = [AcmeChallengeType.DNS_01];
            } else {
              challengeTypes = [AcmeChallengeType.HTTP_01, AcmeChallengeType.DNS_01];
            }
            for (const challengeType of challengeTypes) {
              // eslint-disable-next-line no-await-in-loop
              await acmeChallengeDAL.create(
                {
                  authId: auth.id,
                  status: AcmeChallengeStatus.Pending,
                  type: challengeType
                },
                tx
              );
            }
          }
          return auth;
        })
      );

      await acmeOrderAuthDAL.insertMany(
        authorizations.map((auth) => ({
          orderId: createdOrder.id,
          authId: auth.id
        })),
        tx
      );
      await auditLogService.createAuditLog({
        ...auditLogInfo,
        projectId: profile.projectId,
        actor: {
          type: ActorType.ACME_ACCOUNT,
          metadata: {
            profileId: account.profileId,
            accountId: account.id
          }
        },
        event: {
          type: EventType.CREATE_ACME_ORDER,
          metadata: {
            orderId: createdOrder.id,
            identifiers: authorizations.map((auth) => ({
              type: auth.identifierType as AcmeIdentifierType,
              value: auth.wildcard ? `*.${auth.identifierValue}` : auth.identifierValue,
              ...(auth.wildcard ? { wildcard: true } : {})
            }))
          }
        }
      });
      return { ...createdOrder, authorizations, account };
    });

    return {
      status: 201,
      body: buildAcmeOrderResource({
        profileId,
        order: order as Parameters<typeof buildAcmeOrderResource>[0]["order"]
      }),
      headers: {
        Location: buildUrl(profileId, `/orders/${order.id}`),
        Link: `<${buildUrl(profileId, "/directory")}>;rel="index"`
      }
    };
  };

  const getAcmeOrder = async ({
    profileId,
    accountId,
    orderId
  }: {
    profileId: string;
    accountId: string;
    orderId: string;
  }): Promise<TAcmeResponse<TAcmeOrderResource>> => {
    const order = await acmeOrderDAL.findByAccountAndOrderIdWithAuthorizations(accountId, orderId);
    if (!order) {
      throw new NotFoundError({ message: "ACME order not found" });
    }
    // Sync order first in case if there is a certificate request that needs to be processed
    await checkAndSyncAcmeOrderStatus({ orderId });
    const updatedOrder = (await acmeOrderDAL.findByAccountAndOrderIdWithAuthorizations(accountId, orderId))!;
    return {
      status: 200,
      body: buildAcmeOrderResource({ profileId, order: updatedOrder }),
      headers: {
        Location: buildUrl(profileId, `/orders/${orderId}`),
        Link: `<${buildUrl(profileId, "/directory")}>;rel="index"`
      }
    };
  };

  const processCertificateIssuanceForOrder = async ({
    caType,
    accountId,
    actorOrgId,
    profileId,
    orderId,
    csr,
    finalizingOrder,
    certificateRequest,
    profile,
    ca,
    tx,
    applicationId
  }: {
    caType: CaType;
    accountId: string;
    actorOrgId: string;
    profileId: string;
    orderId: string;
    csr: string;
    finalizingOrder: {
      notBefore?: Date | null;
      notAfter?: Date | null;
    };
    certificateRequest: ReturnType<typeof extractCertificateRequestFromCSR>;
    profile: TCertificateProfileWithConfigs;
    ca: Awaited<ReturnType<typeof certificateAuthorityDAL.findByIdWithAssociatedCa>>;
    tx?: Knex;
    applicationId?: string;
  }): Promise<{ certificateId?: string; certIssuanceJobData?: TIssueCertificateFromProfileJobData }> => {
    if (caType === CaType.INTERNAL) {
      const internalPolicy = await certificatePolicyDAL.findById(profile.certificatePolicyId);

      const result = await certificateV3Service.signCertificateFromProfile({
        enrollment: { type: ActorType.ACME_ACCOUNT, id: accountId, orgId: actorOrgId },
        profileId,
        csr,
        notBefore: finalizingOrder.notBefore ? new Date(finalizingOrder.notBefore) : undefined,
        notAfter: finalizingOrder.notAfter ? new Date(finalizingOrder.notAfter) : undefined,
        validity: !finalizingOrder.notAfter
          ? {
              ttl: resolveEffectiveTtl({
                requestTtl: undefined,
                profileDefaultTtlDays: profile.defaults?.ttlDays,
                policyMaxValidity: internalPolicy?.validity?.max,
                flowDefaultTtl: "47d"
              })
            }
          : // ttl is not used if notAfter is provided
            ({ ttl: "0d" } as const),
        enrollmentType: EnrollmentType.ACME,
        applicationId,
        // Links the certificate request to this order so checkAndSyncAcmeOrderStatus can reconcile
        // an order left in `processing` if the process dies mid-issuance.
        acmeOrderId: orderId
      });
      if ("certificateId" in result) {
        return {
          certificateId: result.certificateId
        };
      }
      return {};
    }

    const { keyAlgorithm: extractedKeyAlgorithm, signatureAlgorithm: extractedSignatureAlgorithm } =
      extractAlgorithmsFromCSR(csr);

    const policy = await certificatePolicyDAL.findById(profile.certificatePolicyId);
    if (!policy) {
      throw new NotFoundError({ message: "Certificate policy not found" });
    }

    const updatedCertificateRequest = {
      ...certificateRequest,
      keyAlgorithm: extractedKeyAlgorithm,
      signatureAlgorithm: extractedSignatureAlgorithm,
      validity: finalizingOrder.notAfter
        ? (() => {
            const notBefore = finalizingOrder.notBefore ? new Date(finalizingOrder.notBefore) : new Date();
            const notAfter = new Date(finalizingOrder.notAfter);
            const diffMs = notAfter.getTime() - notBefore.getTime();
            const diffDays = Math.round(diffMs / (1000 * 60 * 60 * 24));
            return { ttl: `${diffDays}d` };
          })()
        : {
            ttl: resolveEffectiveTtl({
              requestTtl: certificateRequest.validity?.ttl,
              profileDefaultTtlDays: profile.defaults?.ttlDays,
              policyMaxValidity: policy?.validity?.max,
              flowDefaultTtl: "47d"
            })
          }
    };
    // Read before converting domain components, as the order path does.
    const encodedNames = extractCsrEncodedNames(csr);
    // Policy check only. DigiCert and GoDaddy fall back to the first SAN when commonName is empty,
    // so forwarding a defaulted one would replace the identifier the client just validated.
    const validationResult = await certificatePolicyService.validateCertificateRequest(
      policy.id,
      withAsciiDomainComponents(applyProfileDefaults(updatedCertificateRequest, profile.defaults)),
      { profileCustomExtensions: profile.defaults?.customExtensions, encodedNames }
    );
    if (!validationResult.isValid) {
      throw new AcmeBadCSRError({ message: `Invalid CSR: ${joinPolicyViolations(validationResult.errors)}` });
    }
    assertAcmeCaSupportsCustomExtensions(caType, validationResult.resolvedCustomExtensions?.length ?? 0);

    await validateCertificateRequestLicense({
      request: updatedCertificateRequest,
      altNames: (updatedCertificateRequest.subjectAlternativeNames ?? []).map((san) => san.value).join(","),
      projectId: profile.projectId,
      projectDAL,
      licenseService,
      quotaDeps: { projectDAL, licenseService, certManagerService, keyStore },
      applicationId,
      profileId: profile.id,
      certificateDAL
    });

    await assertPendingCertificateRequestsLimit({
      resourceLimits: await getResourceLimits(licenseService, actorOrgId),
      certificateRequestDAL,
      orgId: actorOrgId,
      tx
    });

    const certRequest = await certificateRequestService.createCertificateRequest({
      enrollment: { type: ActorType.ACME_ACCOUNT, id: accountId, orgId: actorOrgId },
      projectId: profile.projectId,
      caId: ca.id,
      profileId: profile.id,
      applicationId,
      commonName: updatedCertificateRequest.commonName ?? "",
      keyUsages: updatedCertificateRequest.keyUsages?.map((usage) => usage.toString()) ?? [],
      extendedKeyUsages: updatedCertificateRequest.extendedKeyUsages?.map((usage) => usage.toString()) ?? [],
      keyAlgorithm: updatedCertificateRequest.keyAlgorithm || "",
      signatureAlgorithm: updatedCertificateRequest.signatureAlgorithm || "",
      altNames: updatedCertificateRequest.subjectAlternativeNames,
      notBefore: updatedCertificateRequest.notBefore,
      notAfter: updatedCertificateRequest.notAfter,
      status: CertificateRequestStatus.PENDING,
      acmeOrderId: orderId,
      csr,
      customExtensions: validationResult.resolvedCustomExtensions,
      ttl: updatedCertificateRequest.validity?.ttl,
      enrollmentType: EnrollmentType.ACME,
      organization: updatedCertificateRequest.organization || undefined,
      organizationalUnit: updatedCertificateRequest.organizationalUnit || undefined,
      country: updatedCertificateRequest.country || undefined,
      state: updatedCertificateRequest.state || undefined,
      locality: updatedCertificateRequest.locality || undefined,
      domainComponents: updatedCertificateRequest.domainComponents,
      tx
    });
    const csrObj = new x509.Pkcs10CertificateRequest(csr);
    const csrPem = csrObj.toString("pem");
    return {
      certIssuanceJobData: {
        certificateId: orderId,
        profileId: profile.id,
        caId: profile.caId || "",
        customExtensions: validationResult.resolvedCustomExtensions,
        ttl: updatedCertificateRequest.validity?.ttl || "47d",
        signatureAlgorithm: updatedCertificateRequest.signatureAlgorithm || "",
        keyAlgorithm: updatedCertificateRequest.keyAlgorithm || "",
        commonName: updatedCertificateRequest.commonName || "",
        altNames:
          updatedCertificateRequest.subjectAlternativeNames?.map((san) => ({ type: san.type, value: san.value })) || [],
        keyUsages: updatedCertificateRequest.keyUsages?.map((usage) => usage.toString()) ?? [],
        extendedKeyUsages: updatedCertificateRequest.extendedKeyUsages?.map((usage) => usage.toString()) ?? [],
        certificateRequestId: certRequest.id,
        csr: csrPem,
        organization: updatedCertificateRequest.organization,
        organizationalUnit: updatedCertificateRequest.organizationalUnit,
        country: updatedCertificateRequest.country,
        state: updatedCertificateRequest.state,
        locality: updatedCertificateRequest.locality,
        ...(applicationId && { applicationId })
      }
    };
  };

  const finalizeAcmeOrder = async ({
    profileId,
    accountId,
    orderId,
    payload,
    auditLogInfo
  }: {
    profileId: string;
    accountId: string;
    orderId: string;
    payload: TFinalizeAcmeOrderPayload;
    auditLogInfo: AuditLogInfo;
  }): Promise<TAcmeResponse<TAcmeOrderResource>> => {
    const profile = (await certificateProfileDAL.findByIdWithConfigs(profileId))!;

    if (!profile.caId) {
      throw new BadRequestError({
        message: "Self-signed certificates are not supported for ACME enrollment"
      });
    }

    const accountApplicationId = (await resolveApplicationIdFromAccount(profileId, accountId)) ?? null;
    if (accountApplicationId) {
      await getEnabledApplicationAcmeConfig(accountApplicationId, profileId);
    }

    let order = await acmeOrderDAL.findByAccountAndOrderIdWithAuthorizations(accountId, orderId);
    if (!order) {
      throw new NotFoundError({ message: "ACME order not found" });
    }
    if (order.status === AcmeOrderStatus.Ready) {
      const { csr } = payload;

      // Everything that can reject the request is validated *before* the order is claimed, so a
      // rejected finalization leaves the order in `ready` and the client can retry with a
      // corrected CSR. This mirrors the previous behaviour, where these errors rolled the
      // enclosing transaction back.
      const ca = await certificateAuthorityDAL.findByIdWithAssociatedCa(profile.caId);
      if (!ca) {
        throw new NotFoundError({ message: "Certificate Authority not found" });
      }
      const finalizeCaType = (ca.externalCa?.type as CaType) ?? CaType.INTERNAL;

      let csrCommonName: string | undefined;
      const $recordFinalizeFailure = (error: unknown) =>
        recordCertificateIssuanceFailure(
          { auditLogService, pkiApplicationDAL },
          {
            auditLogInfo: {
              ...auditLogInfo,
              actor: { type: ActorType.ACME_ACCOUNT, metadata: { profileId, accountId } }
            },
            projectId: profile.projectId,
            error,
            metadata: {
              operation:
                finalizeCaType === CaType.INTERNAL
                  ? CertificateIssuanceOperation.SIGN
                  : CertificateIssuanceOperation.ORDER,
              enrollmentType: EnrollmentType.ACME,
              certificateProfileId: profileId,
              profileName: profile.slug,
              caId: ca.id,
              caName: ca.name,
              commonName: csrCommonName,
              applicationId: accountApplicationId
            }
          }
        );

      const certificateRequest = await (async () => {
        try {
          return extractCertificateRequestFromCSR(csr);
        } catch (error) {
          await $recordFinalizeFailure(error);
          throw error;
        }
      })();
      csrCommonName = certificateRequest.commonName;

      const $rejectCsr = async (message: string) => {
        const error = new AcmeBadCSRError({ message });
        await $recordFinalizeFailure(error);
        return error;
      };

      if (certificateRequest.subjectAlternativeNames?.some((san) => !ACME_SAN_TYPES.includes(san.type))) {
        throw await $rejectCsr("Invalid CSR: Only DNS and IP subject alternative names are supported");
      }

      // Build a set of "type:value" pairs from CSR SANs to match against authorized identifiers
      const sanTypeToIdentifierType: Partial<Record<CertSubjectAlternativeNameType, AcmeIdentifierType>> = {
        [CertSubjectAlternativeNameType.DNS_NAME]: AcmeIdentifierType.DNS,
        [CertSubjectAlternativeNameType.IP_ADDRESS]: AcmeIdentifierType.IP
      };
      const csrIdentifierPairs = new Set(
        (certificateRequest.subjectAlternativeNames ?? [])
          .map((san) => {
            const identifierType = sanTypeToIdentifierType[san.type];
            return identifierType ? `${identifierType}:${san.value.toLowerCase()}` : null;
          })
          .filter(Boolean)
      );
      // ACME clients (e.g., lego) set the CN to the IP address for IP certificate requests.
      // We need to detect whether the CN is an IP to match it against the correct identifier type,
      // otherwise "ip:127.0.0.1" in the authorization won't match "dns:127.0.0.1" from the CN.
      if (certificateRequest.commonName) {
        const cnType = validateIpIdentifier(certificateRequest.commonName)
          ? AcmeIdentifierType.IP
          : AcmeIdentifierType.DNS;
        csrIdentifierPairs.add(`${cnType}:${certificateRequest.commonName.toLowerCase()}`);
      }
      const authIdentifierPairs = new Set(
        order.authorizations.map((auth) => {
          const value = auth.wildcard ? `*.${auth.identifierValue}` : auth.identifierValue;
          return `${auth.identifierType}:${value.toLowerCase()}`;
        })
      );
      if (
        csrIdentifierPairs.size !== authIdentifierPairs.size ||
        ![...authIdentifierPairs].every((id) => csrIdentifierPairs.has(id))
      ) {
        throw await $rejectCsr("Invalid CSR: Common name + SANs mismatch with order identifiers");
      }

      certificateRequest.subjectAlternativeNames = applyCommonNameDefaultSan({
        defaults: profile.defaults,
        enrollmentType: EnrollmentType.ACME,
        csrCommonName: certificateRequest.commonName,
        subjectAlternativeNames: certificateRequest.subjectAlternativeNames,
        isCsrSignedAsSent: caSignsCsrAsSent(finalizeCaType)
      }).subjectAlternativeNames;

      // Issuance context. These are reads only, and they deliberately run outside a transaction:
      // holding a pooled connection across signing is what let concurrent finalizations exhaust
      // the connection pool and deadlock every request in the process.
      // TODO: ideally, this should be doen with onRequest: verifyAuth([AuthMode.ACME_JWS_SIGNATURE]), instead?
      const { ownerOrgId: actorOrgId } = (await certificateProfileDAL.findByIdWithOwnerOrgId(profileId))!;

      assertCaInProfileProject(ca, profile);

      try {
        await assertCsrKeyIssuable({
          caName: ca.name,
          caKeyAlgorithm: ca.internalCa?.keyAlgorithm,
          csr: parseCsr(csr),
          hideCaName: true
        });
      } catch (error) {
        if (error instanceof BadRequestError) throw await $rejectCsr(`Invalid CSR: ${error.message}`);
        await $recordFinalizeFailure(error);
        throw error;
      }

      const matchedApprovalPolicy = await matchCertificateRequestApprovalPolicy(
        { approvalPolicyService, approvalPolicyDAL },
        {
          projectId: profile.projectId,
          profileName: profile.slug,
          applicationId: accountApplicationId,
          actor: ActorType.ACME_ACCOUNT
        }
      );

      const approvalContext = matchedApprovalPolicy
        ? await (async () => {
            const policy = await certificatePolicyDAL.findById(profile.certificatePolicyId);
            if (!policy) {
              throw new NotFoundError({ message: "Certificate policy not found" });
            }

            const csrAlgorithms = extractAlgorithmsFromCSR(csr);
            const algorithms = {
              keyAlgorithm: csrAlgorithms.keyAlgorithm,
              signatureAlgorithm:
                finalizeCaType === CaType.INTERNAL && ca.internalCa
                  ? resolveCsrSigningAlgorithm({
                      caKeyAlgorithm: ca.internalCa.keyAlgorithm as CertKeyAlgorithm,
                      requiredSignatureAlgorithm: await caKeySourceService.getRequiredSignatureAlgorithm({
                        caId: ca.id,
                        keyAlgorithm: ca.internalCa.keyAlgorithm as CertKeyAlgorithm
                      }),
                      profileDefaultSignatureAlgorithm: profile.defaults?.signatureAlgorithm,
                      csrSignatureAlgorithm: csrAlgorithms.signatureAlgorithm
                    })
                  : csrAlgorithms.signatureAlgorithm
            };

            let encodedNames: TEncodedRequestNames;
            try {
              encodedNames = extractCsrEncodedNames(csr);
            } catch (error) {
              if (error instanceof BadRequestError) {
                throw new AcmeBadCSRError({ message: `Invalid CSR: ${error.message}` });
              }
              throw error;
            }
            // The key algorithm spread in is the CSR's own, so a profile default cannot override what
            // the key actually is, which would fail a policy the CSR itself satisfies. The signature
            // algorithm is the one the CA will sign with.
            const requestWithDefaults = applyProfileDefaults(
              { ...certificateRequest, ...algorithms },
              profile.defaults
            );
            try {
              assertSignatureOnlyKeyUsages(algorithms.keyAlgorithm, requestWithDefaults.keyUsages);
            } catch (error) {
              if (error instanceof BadRequestError) {
                throw new AcmeBadCSRError({ message: `Invalid CSR: ${error.message}` });
              }
              throw error;
            }
            const validationResult = await certificatePolicyService.validateCertificateRequest(
              policy.id,
              withAsciiDomainComponents(requestWithDefaults),
              { profileCustomExtensions: profile.defaults?.customExtensions, encodedNames }
            );
            if (!validationResult.isValid) {
              throw new AcmeBadCSRError({ message: `Invalid CSR: ${joinPolicyViolations(validationResult.errors)}` });
            }
            assertAcmeCaSupportsCustomExtensions(
              finalizeCaType,
              validationResult.resolvedCustomExtensions?.length ?? 0
            );

            // Checks the PQC entitlement only: without altNames and quotaDeps it skips the SAN and
            // certificate caps, which this path did not enforce at submission before.
            await validateCertificateRequestLicense({
              request: algorithms,
              projectId: profile.projectId,
              projectDAL,
              licenseService
            });

            return {
              approvalPolicy: matchedApprovalPolicy,
              policy,
              algorithms,
              resolvedCustomExtensions: validationResult.resolvedCustomExtensions
            };
          })().catch(async (error: unknown) => {
            await $recordFinalizeFailure(error);
            if (error instanceof ProfileDefaultSignatureAlgorithmError) {
              throw new AcmeServerInternalError({ message: error.message });
            }
            throw error;
          })
        : undefined;

      // Claims the order under a row lock and asserts it is still finalizable. The approval path
      // runs this inside the same transaction as its writes, since it never signs and so never
      // holds a connection across network I/O. The signing path commits the claim on its own, so
      // that no connection stays held while the certificate is signed.
      const $claimOrderForFinalization = async (tx: Knex) => {
        const claimedOrder = (await acmeOrderDAL.findByIdForFinalization(orderId, tx))!;
        if (claimedOrder.status !== AcmeOrderStatus.Ready) {
          throw new AcmeOrderNotReadyError({ message: "ACME order is not ready" });
        }
        if (claimedOrder.expiresAt < new Date()) {
          throw new AcmeOrderNotReadyError({ message: "ACME order has expired" });
        }
        return claimedOrder;
      };

      let certIssuanceJobData: TIssueCertificateFromProfileJobData | undefined;

      if (approvalContext) {
        const { approvalPolicy, policy } = approvalContext;
        const $recordApprovalFailure = async (error: unknown) => {
          if (!(error instanceof AcmeOrderNotReadyError)) await $recordFinalizeFailure(error);
          if (error instanceof BadRequestError && error.name === "ResourceLimitExceeded") {
            throw new AcmeRateLimitedError({ message: error.message });
          }
          throw error;
        };

        const resourceLimits = await getResourceLimits(licenseService, actorOrgId);
        // No signing happens on this path, so it keeps its original single-transaction shape: the
        // claim, the certificate request, its approval request and the status flip stay atomic.
        const notifyApprovers = await acmeOrderDAL
          .transaction(async (tx) => {
            const finalizingOrder = await $claimOrderForFinalization(tx);

            const ttl = finalizingOrder.notAfter
              ? (() => {
                  const notBefore = finalizingOrder.notBefore ? new Date(finalizingOrder.notBefore) : new Date();
                  const notAfter = new Date(finalizingOrder.notAfter);
                  const diffMs = notAfter.getTime() - notBefore.getTime();
                  const diffDays = Math.round(diffMs / (1000 * 60 * 60 * 24));
                  return `${diffDays}d`;
                })()
              : resolveEffectiveTtl({
                  requestTtl: undefined,
                  profileDefaultTtlDays: profile.defaults?.ttlDays,
                  policyMaxValidity: policy?.validity?.max,
                  flowDefaultTtl: "47d"
                });

            const altNames = certificateRequest.subjectAlternativeNames?.map((san) => ({
              type: san.type,
              value: san.value
            }));

            const held = await holdCertificateRequestForApproval(
              { certificateRequestDAL, approvalPolicyService },
              {
                approvalPolicy,
                projectId: profile.projectId,
                organizationId: actorOrgId,
                createCertificateRequest: () =>
                  certificateRequestDAL.create(
                    {
                      projectId: profile.projectId,
                      profileId: profile.id,
                      applicationId: accountApplicationId ?? null,
                      commonName: certificateRequest.commonName || null,
                      altNames: altNames ? JSON.stringify(altNames) : null,
                      keyUsages: certificateRequest.keyUsages || null,
                      extendedKeyUsages: certificateRequest.extendedKeyUsages || null,
                      notBefore: finalizingOrder.notBefore || null,
                      notAfter: finalizingOrder.notAfter || null,
                      ...approvalContext.algorithms,
                      ttl,
                      enrollmentType: EnrollmentType.ACME,
                      status: CertificateRequestStatus.PENDING_APPROVAL,
                      customExtensions: approvalContext?.resolvedCustomExtensions
                        ? JSON.stringify(approvalContext.resolvedCustomExtensions)
                        : null,
                      organization: certificateRequest.organization || null,
                      organizationalUnit: certificateRequest.organizationalUnit || null,
                      country: certificateRequest.country || null,
                      state: certificateRequest.state || null,
                      locality: certificateRequest.locality || null,
                      domainComponents: certificateRequest.domainComponents
                        ? certificateRequest.domainComponents.join(",")
                        : null,
                      basicConstraints: certificateRequest.basicConstraints
                        ? JSON.stringify(certificateRequest.basicConstraints)
                        : null,
                      acmeOrderId: orderId,
                      csr
                    },
                    tx
                  ),
                requestData: {
                  profileId,
                  profileName: profile.slug,
                  certificateRequest: {
                    commonName: certificateRequest.commonName,
                    organization: certificateRequest.organization,
                    organizationalUnit: certificateRequest.organizationalUnit,
                    country: certificateRequest.country,
                    state: certificateRequest.state,
                    locality: certificateRequest.locality,
                    domainComponents: certificateRequest.domainComponents,
                    keyUsages: certificateRequest.keyUsages,
                    extendedKeyUsages: certificateRequest.extendedKeyUsages,
                    altNames,
                    validity: { ttl },
                    notBefore: finalizingOrder.notBefore?.toISOString(),
                    notAfter: finalizingOrder.notAfter?.toISOString(),
                    signatureAlgorithm:
                      finalizeCaType === CaType.INTERNAL ? approvalContext.algorithms.signatureAlgorithm : undefined,
                    keyAlgorithm: undefined,
                    basicConstraints: certificateRequest.basicConstraints
                  }
                },
                justification: `ACME certificate request for ${certificateRequest.commonName || profile.slug}`,
                requester: {
                  actor: ActorType.ACME_ACCOUNT,
                  actorId: accountId,
                  name: `ACME Account (${accountId})`,
                  email: ""
                },
                resourceLimits,
                tx
              }
            );

            // Return the order in processing status - client will poll until approved
            await acmeOrderDAL.updateById(orderId, { status: AcmeOrderStatus.Processing, csr }, tx);

            logger.info(
              {
                certificateRequestId: held.certificateRequestId,
                approvalRequestId: held.approvalRequestId,
                profileId,
                profileName: profile.slug,
                orderId
              },
              "ACME certificate request requires approval"
            );
            return held.notifyApprovers;
          })
          .catch($recordApprovalFailure);
        await notifyApprovers();
      } else {
        // Commit the claim on its own so the connection is released before signing starts.
        const finalizingOrder = await acmeOrderDAL.transaction(async (tx) => {
          const claimedOrder = await $claimOrderForFinalization(tx);
          await acmeOrderDAL.updateById(orderId, { status: AcmeOrderStatus.Processing, csr }, tx);
          return claimedOrder;
        });

        const caType = finalizeCaType;
        // Set once the certificate and its order-linked request are durably committed, which happens
        // inside processCertificateIssuanceForOrder rather than here. Anything that fails after that
        // point must not invalidate the order, or a real certificate is stranded.
        let issuedCertificateId: string | undefined;
        try {
          // Signing runs with no ambient transaction. The internal CA and the external-CA paths
          // each open their own short write transaction internally, so at no point does one
          // request hold a connection while waiting for another.
          const result = await processCertificateIssuanceForOrder({
            caType,
            accountId,
            actorOrgId,
            profileId,
            orderId,
            csr,
            finalizingOrder,
            certificateRequest,
            profile,
            ca,
            applicationId: accountApplicationId ?? undefined
          });
          issuedCertificateId = result.certificateId;
          await acmeOrderDAL.updateById(orderId, {
            status: result.certificateId ? AcmeOrderStatus.Valid : AcmeOrderStatus.Processing,
            csr,
            certificateId: result.certificateId
          });
          certIssuanceJobData = result.certIssuanceJobData;
        } catch (exp) {
          logger.error(exp, "Failed to sign certificate");
          if (issuedCertificateId) {
            // The certificate is already issued and committed, and its certificate request is marked
            // ISSUED against this order, so marking the order invalid here would strand a real
            // certificate that nothing reconciles. Leave the order in `processing` instead —
            // checkAndSyncAcmeOrderStatus resolves it to `valid` off the linked request on the next
            // poll. Only the order bookkeeping failed; the client's certificate is intact.
            throw new AcmeServerInternalError({
              message: "Failed to finalize certificate issuance"
            });
          }
          await $recordFinalizeFailure(exp);
          await acmeOrderDAL.updateById(orderId, {
            csr,
            status: AcmeOrderStatus.Invalid,
            error: exp instanceof Error ? exp.message : "Unknown error"
          });
          if (exp instanceof ProfileDefaultSignatureAlgorithmError) {
            throw new AcmeServerInternalError({ message: exp.message });
          }
          if (exp instanceof BadRequestError && exp.name === "ResourceLimitExceeded") {
            throw new AcmeRateLimitedError({ message: exp.message });
          }
          if (exp instanceof BadRequestError) {
            throw new AcmeBadCSRError({ message: `Invalid CSR: ${exp.message}` });
          }
          if (exp instanceof AcmeError) {
            throw exp;
          }
          throw new AcmeServerInternalError({
            message: "Failed to sign certificate with internal error"
          });
        }
      }

      if (certIssuanceJobData) {
        // We commit the order writes before queuing the job, otherwise the job may fail with a
        // not-found error.
        try {
          await certificateIssuanceQueue.queueCertificateIssuance(certIssuanceJobData);
        } catch (error) {
          if (certIssuanceJobData.certificateRequestId) {
            tagErrorWithCertificateRequest(error, certIssuanceJobData.certificateRequestId);
          }
          await $recordFinalizeFailure(error);
          throw error;
        }
      }
      const updatedOrder = (await acmeOrderDAL.findByAccountAndOrderIdWithAuthorizations(accountId, orderId))!;
      const finalizedCsr = extractCertificateRequestFromCSR(updatedOrder.csr!);
      order = updatedOrder;
      await auditLogService.createAuditLog({
        ...auditLogInfo,
        projectId: profile.projectId,
        actor: {
          type: ActorType.ACME_ACCOUNT,
          metadata: {
            profileId,
            accountId
          }
        },
        event: {
          type: EventType.FINALIZE_ACME_ORDER,
          metadata: {
            orderId: updatedOrder.id,
            commonName: finalizedCsr.commonName || "",
            csr: updatedOrder.csr!
          }
        }
      });
    } else if (order.status !== AcmeOrderStatus.Valid) {
      throw new AcmeOrderNotReadyError({ message: "ACME order is not ready" });
    }
    return {
      status: 200,
      body: buildAcmeOrderResource({ profileId, order }),
      headers: {
        Location: buildUrl(profileId, `/orders/${orderId}`),
        Link: `<${buildUrl(profileId, "/directory")}>;rel="index"`
      }
    };
  };

  const downloadAcmeCertificate = async ({
    profileId,
    accountId,
    orderId,
    auditLogInfo
  }: {
    profileId: string;
    accountId: string;
    orderId: string;
    auditLogInfo: AuditLogInfo;
  }): Promise<TAcmeResponse<string>> => {
    const accountApplicationId = await resolveApplicationIdFromAccount(profileId, accountId);
    const profile = await validateAcmeProfile(profileId, accountApplicationId);
    const order = await acmeOrderDAL.findByAccountAndOrderIdWithAuthorizations(accountId, orderId);
    if (!order) {
      throw new NotFoundError({ message: "ACME order not found" });
    }
    // Sync order first in case if there is a certificate request that needs to be processed
    const syncedOrder = await checkAndSyncAcmeOrderStatus({ orderId });
    if (syncedOrder.status !== AcmeOrderStatus.Valid) {
      throw new AcmeOrderNotReadyError({ message: "ACME order is not valid" });
    }
    if (!syncedOrder.certificateId) {
      throw new NotFoundError({ message: "The certificate for this ACME order no longer exists" });
    }

    const certificate = await certificateDAL.findById(syncedOrder.certificateId);
    if (certificate) assertCertificateMaterialAvailable(certificate);

    const certBody = await certificateBodyDAL.findOne({ certId: syncedOrder.certificateId });
    const certificateManagerKeyId = await kmsDataKeyService.getProjectCertificateKmsKeyId(profile.projectId);

    const kmsDecryptor = await kmsKeyService.decryptWithKmsKey({
      kmsId: certificateManagerKeyId
    });
    const decryptedCert = await kmsDecryptor({
      cipherTextBlob: certBody.encryptedCertificate
    });
    const certObj = new x509.X509Certificate(decryptedCert);
    const decryptedCertChain = await kmsDecryptor({
      cipherTextBlob: certBody.encryptedCertificateChain!
    });
    const certificateChain = decryptedCertChain.toString();

    const certLeaf = certObj.toString("pem").trim().replace("\n", "\r\n");
    const certChain = certificateChain.trim().replace("\n", "\r\n");

    await auditLogService.createAuditLog({
      ...auditLogInfo,
      projectId: profile.projectId,
      actor: {
        type: ActorType.ACME_ACCOUNT,
        metadata: {
          profileId,
          accountId
        }
      },
      event: {
        type: EventType.DOWNLOAD_ACME_CERTIFICATE,
        metadata: {
          orderId,
          certificateId: syncedOrder.certificateId,
          commonName: Array.from(certObj.subjectName.getField("CN")?.values() || [])[0] || "",
          serialNumber: certObj.serialNumber
        }
      }
    });

    return {
      status: 200,
      body:
        // The final line is needed, otherwise some clients will not parse the certificate chain correctly
        // ref: https://github.com/certbot/certbot/blob/4d5d5f7ae8164884c841969e46caed8db1ad34af/certbot/src/certbot/crypto_util.py#L506-L514
        `${certLeaf}\r\n${certChain}\r\n`,
      headers: {
        Location: buildUrl(profileId, `/orders/${orderId}/certificate`),
        Link: `<${buildUrl(profileId, "/directory")}>;rel="index"`
      }
    };
  };

  const listAcmeOrders = async ({
    profileId,
    accountId
  }: {
    profileId: string;
    accountId: string;
  }): Promise<TAcmeResponse<TListAcmeOrdersResponse>> => {
    const orders = await acmeOrderDAL.listByAccountId(accountId);
    return {
      status: 200,
      body: { orders: orders.map((order) => buildUrl(profileId, `/orders/${order.id}`)) },
      headers: {
        Link: `<${buildUrl(profileId, "/directory")}>;rel="index"`
      }
    };
  };

  /** --------------------------------------------------------------
   * ACME Authorization
   * -------------------------------------------------------------- */
  const getAcmeAuthorization = async ({
    profileId,
    accountId,
    authzId
  }: {
    profileId: string;
    accountId: string;
    authzId: string;
  }): Promise<TAcmeResponse<TGetAcmeAuthorizationResponse>> => {
    const auth = await acmeAuthDAL.findByAccountIdAndAuthIdWithChallenges(accountId, authzId);
    if (!auth) {
      throw new NotFoundError({ message: "ACME authorization not found" });
    }
    return {
      status: 200,
      body: {
        status: auth.status,
        expires: auth.expiresAt.toISOString(),
        identifier: {
          type: auth.identifierType,
          value: auth.identifierValue
        },
        ...(auth.wildcard ? { wildcard: true } : {}),
        challenges: auth.challenges.map((challenge) => {
          return {
            type: challenge.type,
            url: buildUrl(profileId, `/authorizations/${authzId}/challenges/${challenge.id}`),
            status: challenge.status,
            token: auth.token!
          };
        })
      },
      headers: {
        Location: buildUrl(profileId, `/authorizations/${authzId}`),
        Link: `<${buildUrl(profileId, "/directory")}>;rel="index"`
      }
    };
  };

  const respondToAcmeChallenge = async ({
    profileId,
    accountId,
    authzId,
    challengeId,
    auditLogInfo
  }: {
    profileId: string;
    accountId: string;
    authzId: string;
    challengeId: string;
    auditLogInfo: AuditLogInfo;
  }): Promise<TAcmeResponse<TRespondToAcmeChallengeResponse>> => {
    const accountApplicationId = await resolveApplicationIdFromAccount(profileId, accountId);
    const profile = await validateAcmeProfile(profileId, accountApplicationId);
    if (accountApplicationId) {
      await getEnabledApplicationAcmeConfig(accountApplicationId, profileId);
    }
    const result = await acmeChallengeDAL.findByAccountAuthAndChallengeId(accountId, authzId, challengeId);
    if (!result) {
      throw new NotFoundError({ message: "ACME challenge not found" });
    }
    await acmeChallengeService.markChallengeAsReady(challengeId);
    await pkiAcmeQueueService.queueChallengeValidation(challengeId);
    const challenge = (await acmeChallengeDAL.findByIdForChallengeValidation(challengeId))!;
    await auditLogService.createAuditLog({
      ...auditLogInfo,
      projectId: profile.projectId,
      actor: {
        type: ActorType.ACME_ACCOUNT,
        metadata: {
          profileId,
          accountId
        }
      },
      event: {
        type: EventType.RESPOND_TO_ACME_CHALLENGE,
        metadata: {
          challengeId,
          type: challenge.type as AcmeChallengeType
        }
      }
    });
    return {
      status: 200,
      body: {
        type: challenge.type,
        url: buildUrl(profileId, `/authorizations/${authzId}/challenges/${challengeId}`),
        status: challenge.status,
        token: challenge.auth.token!
      },
      headers: {
        Location: buildUrl(profileId, `/authorizations/${authzId}/challenges/${challengeId}`),
        Link: [
          `<${buildUrl(profileId, `/authorizations/${authzId}`)}>;rel="up"`,
          `<${buildUrl(profileId, "/directory")}>;rel="index"`
        ]
      }
    };
  };

  return {
    validateJwsPayload,
    validateNewAccountJwsPayload,
    validateExistingAccountJwsPayload,
    getAcmeDirectory,
    getAcmeNewNonce,
    createAcmeAccount,
    createAcmeOrder,
    deactivateAcmeAccount,
    listAcmeOrders,
    getAcmeOrder,
    finalizeAcmeOrder,
    downloadAcmeCertificate,
    getAcmeAuthorization,
    respondToAcmeChallenge
  };
};
