import net from "node:net";

import * as x509 from "@peculiar/x509";

import { TableName } from "@app/db/schemas";
import type { TActorContext } from "@app/domains/lib/actor-context";
import { TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import { keyAlgorithmToAlgCfg } from "@app/lib/certificates/x509-fns";
import { crypto } from "@app/lib/crypto/cryptography";
import { BadRequestError, NotFoundError } from "@app/lib/errors";
import { ProcessedPermissionRules } from "@app/lib/knex/permission-filter-utils";
import { logger } from "@app/lib/logger";
import { QueueJobs, QueueName } from "@app/queue";
import { TAppConnectionDALFactory } from "@app/services/app-connection/app-connection-dal";
import { AppConnection } from "@app/services/app-connection/app-connection-enums";
import { decryptAppConnectionCredentials } from "@app/services/app-connection/app-connection-fns";
import {
  buildZeroSslAuthHeader,
  getZeroSslApiBaseUrl,
  TZeroSslConnection,
  ZEROSSL_ERROR_CODES,
  ZeroSslApiError
} from "@app/services/app-connection/zerossl";
import {
  CertificateRequestStatus,
  CertSubjectAlternativeNameType
} from "@app/services/certificate-common/certificate-constants";
import {
  extractAlgorithmsFromCSR,
  extractCertificateRequestFromCSR
} from "@app/services/certificate-common/certificate-csr-utils";
import {
  TZeroSslExternalMetadata,
  ZeroSslExternalMetadataSchema
} from "@app/services/certificate-common/external-metadata-schemas";
import { TCertificateRequestDALFactory } from "@app/services/certificate-request/certificate-request-dal";
import {
  extractExternallyIssuedCertificateFields,
  linkRenewedCertificate
} from "@app/services/certificate/certificate-fns";
import { CertKeyAlgorithm, CertStatus, CrlReason } from "@app/services/certificate/certificate-types";
import { TResourceMetadataDALFactory } from "@app/services/resource-metadata/resource-metadata-dal";
import { copyMetadataFromRequestToCertificate } from "@app/services/resource-metadata/resource-metadata-fns";

import { TCertificateAuthorityDALFactory } from "../certificate-authority-dal";
import { CaStatus, CaType } from "../certificate-authority-enums";
import { caNotFoundError, duplicateCaNameError, externalCaNotSavedError } from "../certificate-authority-errors";
import { externalCaDnsZoneFns } from "../dns-providers/external-ca-dns-zones";
import { ExternalCaStoredDnsZoneSchema } from "../dns-providers/external-ca-dns-zones-schemas";
import { createZeroSslApiClient, TZeroSslApiClient } from "./zerossl-api-client";
import {
  ZEROSSL_CANCEL_BEST_EFFORT_TIMEOUT_MS,
  ZEROSSL_DCV_CLEANUP_MAX_ATTEMPTS,
  ZEROSSL_DCV_CLEANUP_RETRY_DELAY_MS,
  ZEROSSL_MAX_PENDING_MESSAGE_LENGTH,
  ZEROSSL_TERMINAL_FAILURE_STATUSES,
  ZeroSslCancelOutcome,
  ZeroSslCancelTerminalReason,
  ZeroSslCertificateStatus,
  ZeroSslRevocationReason
} from "./zerossl-certificate-authority-enums";
import { ZeroSslCertificateRequestMetadataSchema } from "./zerossl-certificate-authority-schemas";
import {
  TCreateZeroSslCertificateAuthorityDTO,
  TUpdateZeroSslCertificateAuthorityDTO,
  TZeroSslCertificateAuthority,
  TZeroSslCertificateAuthorityFnsDeps,
  TZeroSslCertificateRequestMetadata,
  TZeroSslCertificateResponse,
  TZeroSslDcvRecord,
  TZeroSslDnsZone
} from "./zerossl-certificate-authority-types";
import {
  collectZeroSslSubjects,
  parseZeroSslValidityDays,
  validateZeroSslIssuanceInputs
} from "./zerossl-certificate-authority-validators";
import { matchZeroSslDcvRecords, zeroSslDomainValidationFactory } from "./zerossl-domain-validation";

const mapCrlReasonToZeroSslReason = (reason: CrlReason): ZeroSslRevocationReason => {
  switch (reason) {
    case CrlReason.KEY_COMPROMISE:
      return ZeroSslRevocationReason.KeyCompromise;
    case CrlReason.AFFILIATION_CHANGED:
      return ZeroSslRevocationReason.AffiliationChanged;
    case CrlReason.SUPERSEDED:
      return ZeroSslRevocationReason.Superseded;
    case CrlReason.CESSATION_OF_OPERATION:
      return ZeroSslRevocationReason.CessationOfOperation;
    default:
      return ZeroSslRevocationReason.Unspecified;
  }
};

const truncatePendingMessage = (message: string): string =>
  message.length > ZEROSSL_MAX_PENDING_MESSAGE_LENGTH
    ? `${message.slice(0, ZEROSSL_MAX_PENDING_MESSAGE_LENGTH - 3)}...`
    : message;

export const buildZeroSslPendingMessage = (response: TZeroSslCertificateResponse): string => {
  const methods = response.validation?.other_methods;
  const entries = methods ? Object.entries(methods) : [];

  if (entries.some(([name]) => net.isIP(name))) {
    const fileContent = entries.find(([, detail]) => detail?.file_validation_content?.length)?.[1]
      ?.file_validation_content;
    const fileUrls = entries.map(([, detail]) => detail?.file_validation_url_http).filter(Boolean);
    const fileToServe = fileContent?.length
      ? `a file containing these ${fileContent.length} lines: ${fileContent.map((line) => `"${line}"`).join(", ")},`
      : "the validation file from ZeroSSL";
    const where = fileUrls.length ? ` at each of these URLs: ${fileUrls.join(", ")}.` : ".";
    return truncatePendingMessage(
      `This order includes an IP address, so ZeroSSL validates every name by HTTP file upload. Serve ${fileToServe}${where} Then verify certificate ${response.id} in ZeroSSL with HTTP file upload.`
    );
  }

  if (entries.length === 1) {
    const [domain, detail] = entries[0];
    if (detail?.cname_validation_p1 && detail?.cname_validation_p2) {
      return truncatePendingMessage(
        `Complete domain validation in ZeroSSL for certificate ${response.id} (${domain}): add CNAME ${detail.cname_validation_p1} -> ${detail.cname_validation_p2} and verify in ZeroSSL.`
      );
    }
    if (detail?.file_validation_url_http) {
      return truncatePendingMessage(
        `Complete validation in ZeroSSL for certificate ${response.id} (${domain}): host the verification file at ${detail.file_validation_url_http} and verify in ZeroSSL.`
      );
    }
  } else if (entries.length > 1) {
    const [firstDomain, firstDetail] = entries[0];
    if (firstDetail?.cname_validation_p1 && firstDetail?.cname_validation_p2) {
      return truncatePendingMessage(
        `Complete domain validation in ZeroSSL for certificate ${response.id} (${entries.length} domains, starting with ${firstDomain}: CNAME ${firstDetail.cname_validation_p1} -> ${firstDetail.cname_validation_p2}).`
      );
    }
    if (firstDetail?.file_validation_url_http) {
      return truncatePendingMessage(
        `Complete validation in ZeroSSL for certificate ${response.id} (${entries.length} domains, starting with ${firstDomain}: ${firstDetail.file_validation_url_http}).`
      );
    }
  }

  return truncatePendingMessage(`Complete domain validation in ZeroSSL for certificate ${response.id}.`);
};

export const buildZeroSslDcvOutcome = ({
  metadata,
  dcvResult,
  certificateId,
  pendingMessage
}: {
  metadata: TZeroSslCertificateRequestMetadata;
  dcvResult: { recordsWritten: boolean; challengeTriggered: boolean; error?: string };
  certificateId: string;
  pendingMessage: string;
}): { metadata: string; pendingMessage: string } => {
  if (dcvResult.challengeTriggered) {
    return {
      metadata: JSON.stringify({ ...metadata, zerossl: { ...metadata.zerossl, challengeTriggered: true } }),
      pendingMessage: `DNS CNAME validation triggered for ZeroSSL certificate ${certificateId}. Waiting for ZeroSSL to issue the certificate.`
    };
  }
  if (dcvResult.recordsWritten) {
    return {
      metadata: JSON.stringify({ ...metadata, zerossl: { ...metadata.zerossl, challengeTriggered: false } }),
      pendingMessage: `DNS CNAME records created for ZeroSSL certificate ${certificateId}. Waiting for DNS propagation before ZeroSSL validation retries automatically.`
    };
  }
  const { dcvRecords: _droppedRecords, challengeTriggered: _droppedFlag, ...manualZeroSslMeta } = metadata.zerossl;
  return {
    metadata: JSON.stringify({ ...metadata, zerossl: manualZeroSslMeta }),
    pendingMessage: dcvResult.error
      ? truncatePendingMessage(`Automatic DNS CNAME validation failed (${dcvResult.error}). ${pendingMessage}`)
      : pendingMessage
  };
};

export const castDbEntryToZeroSslCertificateAuthority = (
  ca: Awaited<ReturnType<TCertificateAuthorityDALFactory["findByIdWithAssociatedCa"]>>
): TZeroSslCertificateAuthority & { credentials: Buffer | null | undefined } => {
  if (!ca.externalCa?.id) {
    throw new BadRequestError({ message: "Malformed ZeroSSL certificate authority" });
  }

  if (!ca.externalCa.appConnectionId) {
    throw new BadRequestError({
      message: "ZeroSSL app connection ID is missing from certificate authority configuration"
    });
  }

  const storedConfig = (ca.externalCa.configuration ?? {}) as { dnsZones?: unknown };
  const parsedDnsZones = ExternalCaStoredDnsZoneSchema.array().safeParse(storedConfig.dnsZones);

  return {
    id: ca.id,
    type: CaType.ZEROSSL,
    enableDirectIssuance: ca.enableDirectIssuance,
    hasDeleteProtection: ca.hasDeleteProtection,
    name: ca.name,
    projectId: ca.projectId,
    credentials: ca.externalCa.credentials,
    configuration: {
      appConnectionId: ca.externalCa.appConnectionId,
      ...(parsedDnsZones.success && parsedDnsZones.data.length > 0 ? { dnsZones: parsedDnsZones.data } : {})
    },
    status: ca.status as CaStatus
  };
};

const getZeroSslClientCredentials = async (
  appConnectionId: string,
  appConnectionDAL: Pick<TAppConnectionDALFactory, "findById">,
  kmsDataKeyService: TKmsDataKeyService
): Promise<{ authHeader: string; baseUrl: string }> => {
  const appConnection = await appConnectionDAL.findById(appConnectionId);
  if (!appConnection) {
    throw new NotFoundError({ message: `ZeroSSL app connection with ID '${appConnectionId}' not found` });
  }
  if (appConnection.app !== AppConnection.ZeroSSL) {
    throw new BadRequestError({ message: `App connection with ID '${appConnectionId}' is not a ZeroSSL connection` });
  }

  const credentials = (await decryptAppConnectionCredentials({
    orgId: appConnection.orgId,
    projectId: appConnection.projectId,
    encryptedCredentials: appConnection.encryptedCredentials,
    kmsDataKeyService
  })) as TZeroSslConnection["credentials"];

  return {
    authHeader: buildZeroSslAuthHeader(credentials.apiKey),
    baseUrl: getZeroSslApiBaseUrl()
  };
};

export const getZeroSslClientForCa = async ({
  caId,
  certificateAuthorityDAL,
  appConnectionDAL,
  kmsDataKeyService,
  timeoutMs
}: {
  caId: string;
  certificateAuthorityDAL: Pick<TCertificateAuthorityDALFactory, "findByIdWithAssociatedCa">;
  appConnectionDAL: Pick<TAppConnectionDALFactory, "findById">;
  kmsDataKeyService: TKmsDataKeyService;
  timeoutMs?: number;
}) => {
  const ca = await certificateAuthorityDAL.findByIdWithAssociatedCa(caId);
  if (!ca.externalCa || ca.externalCa.type !== CaType.ZEROSSL) {
    throw new BadRequestError({ message: `CA is not a ZeroSSL certificate authority [caId=${caId}]` });
  }
  const zerosslCa = castDbEntryToZeroSslCertificateAuthority(ca);
  const { authHeader, baseUrl } = await getZeroSslClientCredentials(
    zerosslCa.configuration.appConnectionId,
    appConnectionDAL,
    kmsDataKeyService
  );
  return {
    ca,
    client: createZeroSslApiClient(authHeader, baseUrl, timeoutMs)
  };
};

type TZeroSslCancelOutcome =
  | { outcome: ZeroSslCancelOutcome.Cancelled }
  | { outcome: ZeroSslCancelOutcome.AlreadyTerminal; reason: ZeroSslCancelTerminalReason }
  | { outcome: ZeroSslCancelOutcome.BeingIssued }
  | { outcome: ZeroSslCancelOutcome.AlreadyIssued }
  | { outcome: ZeroSslCancelOutcome.CannotCancel; status?: ZeroSslCertificateStatus }
  | { outcome: ZeroSslCancelOutcome.Retryable; error: ZeroSslApiError }
  | { outcome: ZeroSslCancelOutcome.ApiError; error: ZeroSslApiError };

const attemptZeroSslOrderCancel = async (
  client: TZeroSslApiClient,
  caId: string,
  certificateId: string
): Promise<TZeroSslCancelOutcome> => {
  try {
    await client.cancelCertificate(certificateId);
    return { outcome: ZeroSslCancelOutcome.Cancelled };
  } catch (error) {
    if (!(error instanceof ZeroSslApiError)) {
      throw error;
    }
    logger.warn(
      `ZeroSSL rejected order cancellation [caId=${caId}] [zerosslCertificateId=${certificateId}] [code=${error.code}] [httpStatus=${error.status}]: ${error.message}`
    );
    if (error.code === ZEROSSL_ERROR_CODES.CERTIFICATE_NOT_FOUND) {
      return { outcome: ZeroSslCancelOutcome.AlreadyTerminal, reason: ZeroSslCancelTerminalReason.NotFound };
    }
    if (error.code === ZEROSSL_ERROR_CODES.CERTIFICATE_NOT_REVOCABLE_BEING_ISSUED) {
      return { outcome: ZeroSslCancelOutcome.BeingIssued };
    }
    if (
      error.code === ZEROSSL_ERROR_CODES.CERTIFICATE_CANNOT_BE_CANCELLED ||
      error.code === ZEROSSL_ERROR_CODES.FAILED_CANCELLING_CERTIFICATE ||
      error.code === ZEROSSL_ERROR_CODES.CERTIFICATE_NOT_IN_REVOCABLE_STATE
    ) {
      const current = await client.getCertificate(certificateId).catch((readError: unknown) => {
        logger.warn(
          `Failed to read ZeroSSL certificate status after cancel rejection [caId=${caId}] [zerosslCertificateId=${certificateId}]: ${readError instanceof Error ? readError.message : String(readError)}`
        );
        return null;
      });
      const status = current?.status?.toLowerCase() as ZeroSslCertificateStatus | undefined;
      if (status === ZeroSslCertificateStatus.Issued) {
        return { outcome: ZeroSslCancelOutcome.AlreadyIssued };
      }
      if (status && ZEROSSL_TERMINAL_FAILURE_STATUSES.includes(status)) {
        return { outcome: ZeroSslCancelOutcome.AlreadyTerminal, reason: ZeroSslCancelTerminalReason.TerminalStatus };
      }
      if (status === ZeroSslCertificateStatus.PendingValidation) {
        return { outcome: ZeroSslCancelOutcome.BeingIssued };
      }
      if (error.code === ZEROSSL_ERROR_CODES.FAILED_CANCELLING_CERTIFICATE) {
        return { outcome: ZeroSslCancelOutcome.Retryable, error };
      }
      return { outcome: ZeroSslCancelOutcome.CannotCancel, status };
    }
    if (error.code === undefined || (error.status !== undefined && error.status >= 500)) {
      return { outcome: ZeroSslCancelOutcome.Retryable, error };
    }
    return { outcome: ZeroSslCancelOutcome.ApiError, error };
  }
};

const mapZeroSslRevokeError = (error: ZeroSslApiError, certificateId: string): BadRequestError => {
  switch (error.code) {
    case ZEROSSL_ERROR_CODES.CERTIFICATE_NOT_IN_REVOCABLE_STATE:
      return new BadRequestError({
        message: `ZeroSSL certificate ${certificateId} is not in a revocable state.`
      });
    case ZEROSSL_ERROR_CODES.CERTIFICATE_REVOCATION_TEMPORARILY_BLOCKED:
      return new BadRequestError({
        message: `ZeroSSL has temporarily blocked revocations on this account for certificate ${certificateId}. Try again later or contact ZeroSSL support.`
      });
    case ZEROSSL_ERROR_CODES.CERTIFICATE_NOT_REVOCABLE_BEING_ISSUED:
      return new BadRequestError({
        message: `ZeroSSL certificate ${certificateId} is currently being issued and cannot be revoked yet. Try again shortly.`
      });
    case ZEROSSL_ERROR_CODES.CERTIFICATE_NOT_REVOCABLE_ALREADY_REPLACED:
      return new BadRequestError({
        message: `ZeroSSL certificate ${certificateId} has already been replaced and cannot be revoked via the ZeroSSL API.`
      });
    case ZEROSSL_ERROR_CODES.REVOCATION_FAILED:
      return new BadRequestError({
        message: `ZeroSSL could not revoke certificate ${certificateId} right now. Try again later.`
      });
    default:
      return new BadRequestError({ message: error.message });
  }
};

export const ZeroSslCertificateAuthorityFns = ({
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
}: TZeroSslCertificateAuthorityFnsDeps) => {
  const dnsZoneLookupDeps = {
    appConnectionDAL,
    kmsDataKeyService,
    instanceConfigService,
    oidcIssuerService,
    gatewayConnectionService,
    gatewayRoutingService
  };

  const domainValidation = zeroSslDomainValidationFactory({
    ...dnsZoneLookupDeps,
    keyStore,
    onCleanupFailed: (records) =>
      queueService.queue(
        QueueName.ZeroSslDcvCleanup,
        QueueJobs.ZeroSslDcvCleanup,
        { records },
        {
          jobId: `zerossl-dcv-cleanup-${crypto.nativeCrypto.randomUUID()}`,
          attempts: ZEROSSL_DCV_CLEANUP_MAX_ATTEMPTS,
          backoff: { type: "exponential", delay: ZEROSSL_DCV_CLEANUP_RETRY_DELAY_MS },
          removeOnComplete: true,
          removeOnFail: true
        }
      )
  });

  const { resolveDnsZones, lockDnsZoneConnections, assertCanUseStoredDnsZoneConnections } = externalCaDnsZoneFns({
    appConnectionService,
    appConnectionDAL,
    dnsZoneLookupDeps
  });

  const createCertificateAuthority = async ({
    name,
    projectId,
    configuration,
    actor,
    status,
    hasDeleteProtection
  }: {
    hasDeleteProtection?: boolean;
    status: CaStatus;
    name: string;
    projectId: string;
    configuration: TCreateZeroSslCertificateAuthorityDTO["configuration"];
    actor: TActorContext;
  }) => {
    const { appConnectionId, dnsZones } = configuration;

    await appConnectionService.validateAppConnectionUsageById(
      AppConnection.ZeroSSL,
      { connectionId: appConnectionId, projectId },
      actor
    );

    const resolvedDnsZones = await resolveDnsZones({ dnsZones, projectId, actor });

    const caEntity = await certificateAuthorityDAL.transaction(async (tx) => {
      try {
        await lockDnsZoneConnections(resolvedDnsZones, tx);

        const ca = await certificateAuthorityDAL.create(
          {
            projectId,
            enableDirectIssuance: false,
            hasDeleteProtection,
            name,
            status
          },
          tx
        );

        await externalCertificateAuthorityDAL.create(
          {
            caId: ca.id,
            appConnectionId,
            type: CaType.ZEROSSL,
            configuration: {
              ...(resolvedDnsZones?.length ? { dnsZones: resolvedDnsZones } : {})
            }
          },
          tx
        );

        return await certificateAuthorityDAL.findByIdWithAssociatedCa(ca.id, tx);
      } catch (error) {
        if ((error as { error?: { code?: string } })?.error?.code === "23505") {
          throw duplicateCaNameError(name);
        }
        throw error;
      }
    });

    if (!caEntity.externalCa?.id) {
      throw externalCaNotSavedError(name);
    }

    return castDbEntryToZeroSslCertificateAuthority(caEntity);
  };

  const updateCertificateAuthority = async ({
    id,
    status,
    configuration,
    actor,
    name,
    hasDeleteProtection
  }: {
    hasDeleteProtection?: boolean;
    id: string;
    status?: CaStatus;
    configuration?: TUpdateZeroSslCertificateAuthorityDTO["configuration"];
    actor: TActorContext;
    name?: string;
  }) => {
    let dnsZonesToStore: TZeroSslDnsZone[] | undefined;
    let accountSwitchCheckedConnectionIds: string[] | undefined;

    if (configuration) {
      const existingCaEntity = await certificateAuthorityDAL.findByIdWithAssociatedCa(id);
      if (!existingCaEntity?.externalCa || existingCaEntity.externalCa.type !== CaType.ZEROSSL) {
        throw caNotFoundError(id);
      }
      const existingCa = castDbEntryToZeroSslCertificateAuthority(existingCaEntity);

      await appConnectionService.validateAppConnectionUsageById(
        AppConnection.ZeroSSL,
        { connectionId: configuration.appConnectionId, projectId: existingCa.projectId },
        actor
      );

      if (
        configuration.dnsZones === undefined &&
        configuration.appConnectionId.toLowerCase() !== existingCa.configuration.appConnectionId.toLowerCase() &&
        existingCa.configuration.dnsZones?.length
      ) {
        await assertCanUseStoredDnsZoneConnections(existingCa.configuration.dnsZones, existingCa.projectId, actor);
        accountSwitchCheckedConnectionIds = existingCa.configuration.dnsZones.map(
          ({ appConnectionId: zoneConnectionId }) => zoneConnectionId
        );
      }

      if (configuration.dnsZones !== undefined) {
        dnsZonesToStore = await resolveDnsZones({
          dnsZones: configuration.dnsZones,
          projectId: existingCa.projectId,
          actor
        });
      }
    }

    const updatedCa = await certificateAuthorityDAL.transaction(async (tx) => {
      try {
        if (configuration) {
          let zonesForUpdate = dnsZonesToStore;
          if (zonesForUpdate === undefined) {
            const lockedConfiguration = await externalCertificateAuthorityDAL.findExternalCaConfigurationForUpdate(
              id,
              CaType.ZEROSSL,
              tx
            );
            zonesForUpdate = lockedConfiguration?.dnsZones;
            const switchesLockedAccount =
              configuration.appConnectionId.toLowerCase() !== lockedConfiguration?.appConnectionId?.toLowerCase();
            const checkedConnectionIds = accountSwitchCheckedConnectionIds ?? [];
            const hasUncheckedZoneConnection = Boolean(
              zonesForUpdate?.some(
                ({ appConnectionId: zoneConnectionId }) => !checkedConnectionIds.includes(zoneConnectionId)
              )
            );
            if (switchesLockedAccount && hasUncheckedZoneConnection) {
              throw new BadRequestError({
                message:
                  "The DNS zones on this certificate authority changed while it was being saved. Reload it and save again."
              });
            }
          }

          await lockDnsZoneConnections(zonesForUpdate, tx);

          await externalCertificateAuthorityDAL.update(
            {
              caId: id,
              type: CaType.ZEROSSL
            },
            {
              appConnectionId: configuration.appConnectionId,
              configuration: {
                ...(zonesForUpdate?.length ? { dnsZones: zonesForUpdate } : {})
              }
            },
            tx
          );
        }

        if (name || status || hasDeleteProtection !== undefined) {
          await certificateAuthorityDAL.updateById(id, { name, status, hasDeleteProtection }, tx);
        }

        return await certificateAuthorityDAL.findByIdWithAssociatedCa(id, tx);
      } catch (error) {
        if (name && (error as { error?: { code?: string } })?.error?.code === "23505") {
          throw duplicateCaNameError(name);
        }
        throw error;
      }
    });

    if (!updatedCa.externalCa?.id) {
      throw new BadRequestError({ message: "Failed to update external certificate authority" });
    }

    return castDbEntryToZeroSslCertificateAuthority(updatedCa);
  };

  const listCertificateAuthorities = async ({
    projectId,
    permissionFilters
  }: {
    projectId: string;
    permissionFilters?: ProcessedPermissionRules;
  }) => {
    const cas = await certificateAuthorityDAL.findWithAssociatedCa(
      {
        [`${TableName.CertificateAuthority}.projectId` as "projectId"]: projectId,
        [`${TableName.ExternalCertificateAuthority}.type` as "type"]: CaType.ZEROSSL
      },
      undefined,
      permissionFilters
    );

    return cas.map((ca) => castDbEntryToZeroSslCertificateAuthority(ca));
  };

  const orderCertificate = async ({
    caId,
    commonName,
    altNames,
    keyAlgorithm,
    ttl,
    csr
  }: {
    caId: string;
    commonName?: string;
    altNames?: { type: CertSubjectAlternativeNameType; value: string }[];
    keyAlgorithm?: CertKeyAlgorithm;
    ttl: string;
    csr?: string;
  }): Promise<{
    metadata: TZeroSslCertificateRequestMetadata;
    encryptedPrivateKey?: Buffer;
    certificateId: string;
    pendingMessage: string;
    dcvRecords: TZeroSslDcvRecord[];
  }> => {
    const { ca, client } = await getZeroSslClientForCa({
      caId,
      certificateAuthorityDAL,
      appConnectionDAL,
      kmsDataKeyService
    });

    const validityDays = parseZeroSslValidityDays(ttl);
    let csrPem = csr?.trim();
    let encryptedPrivateKey: Buffer | undefined;
    let effectiveCommonName: string;
    let subjects: ReturnType<typeof collectZeroSslSubjects>["subjects"];

    if (csrPem) {
      const csrDerived = extractCertificateRequestFromCSR(csrPem);
      const csrAlgorithms = extractAlgorithmsFromCSR(csrPem);
      validateZeroSslIssuanceInputs({
        keyAlgorithm: csrAlgorithms.keyAlgorithm,
        altNames: csrDerived.subjectAlternativeNames,
        commonName: csrDerived.commonName,
        ttl
      });
      const collected = collectZeroSslSubjects({
        commonName: csrDerived.commonName,
        altNames: csrDerived.subjectAlternativeNames
      });
      effectiveCommonName = collected.commonName;
      subjects = collected.subjects;
    } else {
      const resolvedKeyAlgorithm = keyAlgorithm ?? CertKeyAlgorithm.RSA_2048;
      validateZeroSslIssuanceInputs({
        keyAlgorithm: resolvedKeyAlgorithm,
        altNames,
        commonName,
        ttl
      });
      const collected = collectZeroSslSubjects({ commonName, altNames });
      effectiveCommonName = collected.commonName;
      subjects = collected.subjects;

      const alg = keyAlgorithmToAlgCfg(resolvedKeyAlgorithm);
      const leafKeys = await crypto.nativeCrypto.subtle.generateKey(alg, true, ["sign", "verify"]);
      const skLeafObj = crypto.nativeCrypto.KeyObject.from(leafKeys.privateKey);
      const privateKeyPem = skLeafObj.export({ format: "pem", type: "pkcs8" }) as string;

      const certificateManagerKmsId = await kmsDataKeyService.getProjectCertificateKmsKeyId(ca.projectId);
      const kmsEncryptor = await kmsKeyService.encryptWithKmsKey({ kmsId: certificateManagerKmsId });
      const { cipherTextBlob } = await kmsEncryptor({ plainText: Buffer.from(privateKeyPem) });
      encryptedPrivateKey = cipherTextBlob;

      const sanEntries = subjects.map((entry) => ({
        type: (entry.type === CertSubjectAlternativeNameType.IP_ADDRESS ? "ip" : "dns") as "ip" | "dns",
        value: entry.value
      }));

      const csrObj = await x509.Pkcs10CertificateRequestGenerator.create({
        name: `CN=${effectiveCommonName}`,
        keys: leafKeys,
        signingAlgorithm: alg,
        extensions: [new x509.SubjectAlternativeNameExtension(sanEntries)]
      });
      csrPem = csrObj.toString("pem");
    }

    let orderResponse: TZeroSslCertificateResponse;
    try {
      orderResponse = await client.createCertificate({
        certificate_domains: subjects.map((entry) => entry.value).join(","),
        certificate_csr: csrPem,
        certificate_validity_days: validityDays,
        strict_domains: 1
      });
    } catch (error) {
      if (error instanceof ZeroSslApiError) {
        throw new BadRequestError({ message: error.message });
      }
      throw error;
    }

    const zerosslCa = castDbEntryToZeroSslCertificateAuthority(ca);
    const matchedDcv = matchZeroSslDcvRecords(orderResponse, zerosslCa.configuration.dnsZones);
    const dcvRecords = matchedDcv.allCovered ? matchedDcv.records : [];

    return {
      metadata: {
        zerossl: {
          certificateId: orderResponse.id,
          validityDays,
          orderPlacedAt: new Date().toISOString(),
          ...(dcvRecords.length > 0 ? { dcvRecords } : {})
        }
      },
      encryptedPrivateKey,
      certificateId: orderResponse.id,
      pendingMessage: buildZeroSslPendingMessage(orderResponse),
      dcvRecords
    };
  };

  const provisionAndVerifyCnameDcv = async ({
    caId,
    certificateId,
    records,
    onProgress,
    isCancelled
  }: {
    caId: string;
    certificateId: string;
    records: TZeroSslDcvRecord[];
    onProgress: (message: string) => Promise<void>;
    isCancelled: () => Promise<boolean>;
  }) => {
    const { client } = await getZeroSslClientForCa({
      caId,
      certificateAuthorityDAL,
      appConnectionDAL,
      kmsDataKeyService
    });
    return domainValidation.provisionAndVerifyCnameDcv({
      records,
      caId,
      certificateId,
      client,
      onProgress,
      isCancelled
    });
  };

  const cleanupDcvRecords = (records?: TZeroSslDcvRecord[]) => domainValidation.cleanupDcvRecords(records);

  const retryDcvCleanup = (records: TZeroSslDcvRecord[]) =>
    domainValidation.cleanupDcvRecords(records, { reportFailures: false });

  const ensureDcvRecords = (records: TZeroSslDcvRecord[]) => domainValidation.ensureDcvRecords(records);

  const persistAndAttachIssuedCertificate = async ({
    caId,
    certificateRequest,
    zerosslCertificateId,
    validityDays,
    encryptedPrivateKey,
    isRenewal,
    originalCertificateId,
    applicationId,
    certificateRequestDAL,
    resourceMetadataDAL
  }: {
    caId: string;
    certificateRequest: {
      id: string;
      profileId?: string | null;
      keyAlgorithm?: string | null;
      signatureAlgorithm?: string | null;
    };
    zerosslCertificateId: string;
    validityDays: TZeroSslExternalMetadata["validityDays"];
    encryptedPrivateKey?: Buffer;
    isRenewal?: boolean;
    originalCertificateId?: string;
    applicationId?: string | null;
    certificateRequestDAL: Pick<TCertificateRequestDALFactory, "findByIdForUpdate" | "attachCertificateIfUnlinked">;
    resourceMetadataDAL: Pick<TResourceMetadataDALFactory, "find" | "insertMany">;
  }) => {
    const { ca, client } = await getZeroSslClientForCa({
      caId,
      certificateAuthorityDAL,
      appConnectionDAL,
      kmsDataKeyService
    });

    const { certificatePem, caBundlePem } = await client.downloadCertificate(zerosslCertificateId);

    const certObj = new x509.X509Certificate(certificatePem);
    const parsedFields = extractExternallyIssuedCertificateFields(certObj);

    const certificateManagerKmsId = await kmsDataKeyService.getProjectCertificateKmsKeyId(ca.projectId);
    const kmsEncryptor = await kmsKeyService.encryptWithKmsKey({ kmsId: certificateManagerKmsId });

    const { cipherTextBlob: encryptedCertificate } = await kmsEncryptor({
      plainText: Buffer.from(new Uint8Array(certObj.rawData))
    });
    const { cipherTextBlob: encryptedCertificateChain } = await kmsEncryptor({
      plainText: Buffer.from(caBundlePem)
    });

    return certificateDAL.transaction(async (tx) => {
      const lockedRequest = await certificateRequestDAL.findByIdForUpdate(certificateRequest.id, tx);
      if (
        !lockedRequest ||
        lockedRequest.status !== CertificateRequestStatus.PENDING_VALIDATION ||
        lockedRequest.certificateId
      ) {
        return { attached: false as const };
      }

      const cert = await certificateDAL.create(
        {
          ...parsedFields,
          caId: ca.id,
          applicationId: applicationId ?? undefined,
          profileId: certificateRequest.profileId ?? undefined,
          status: CertStatus.ACTIVE,
          projectId: ca.projectId,
          friendlyName: parsedFields.commonName || "",
          commonName: parsedFields.commonName || "",
          keyUsages: parsedFields.keyUsages ?? [],
          extendedKeyUsages: parsedFields.extendedKeyUsages ?? [],
          keyAlgorithm: parsedFields.keyAlgorithm ?? certificateRequest.keyAlgorithm ?? undefined,
          signatureAlgorithm: parsedFields.signatureAlgorithm ?? certificateRequest.signatureAlgorithm ?? undefined,
          externalMetadata: {
            type: CaType.ZEROSSL,
            certificateId: zerosslCertificateId,
            validityDays
          } satisfies TZeroSslExternalMetadata,
          renewedFromCertificateId: isRenewal && originalCertificateId ? originalCertificateId : null
        },
        tx
      );

      if (isRenewal && originalCertificateId) {
        await linkRenewedCertificate(certificateDAL, originalCertificateId, cert.id, tx);
      }

      await certificateBodyDAL.create(
        {
          certId: cert.id,
          encryptedCertificate,
          encryptedCertificateChain
        },
        tx
      );

      if (encryptedPrivateKey) {
        await certificateSecretDAL.create(
          {
            certId: cert.id,
            encryptedPrivateKey
          },
          tx
        );
      }

      await copyMetadataFromRequestToCertificate(resourceMetadataDAL, {
        certificateRequestId: certificateRequest.id,
        certificateId: cert.id,
        tx
      });

      const attachedRequest = await certificateRequestDAL.attachCertificateIfUnlinked(
        certificateRequest.id,
        cert.id,
        tx
      );

      if (!attachedRequest) {
        throw new Error(
          `Failed to attach issued ZeroSSL certificate to locked request [certificateRequestId=${certificateRequest.id}]`
        );
      }

      return {
        attached: true as const,
        certificateId: cert.id,
        certificatePem,
        certificateRequest: attachedRequest
      };
    });
  };

  const cancelPendingRequest = async ({ caId, metadata }: { caId: string; metadata?: string | null }) => {
    if (!metadata) return;

    let rawMetadata: unknown;
    try {
      rawMetadata = JSON.parse(metadata);
    } catch {
      return;
    }

    const parsed = ZeroSslCertificateRequestMetadataSchema.safeParse(rawMetadata);
    if (!parsed.success) return;

    const { certificateId, dcvRecords } = parsed.data.zerossl;
    const { client } = await getZeroSslClientForCa({
      caId,
      certificateAuthorityDAL,
      appConnectionDAL,
      kmsDataKeyService
    });

    const result = await attemptZeroSslOrderCancel(client, caId, certificateId);
    switch (result.outcome) {
      case ZeroSslCancelOutcome.Cancelled:
        void cleanupDcvRecords(dcvRecords);
        return;
      case ZeroSslCancelOutcome.AlreadyTerminal:
        if (result.reason === ZeroSslCancelTerminalReason.NotFound) {
          logger.warn(
            `ZeroSSL certificate not found during cancel, allowing local cancel [caId=${caId}] [zerosslCertificateId=${certificateId}]`
          );
        }
        void cleanupDcvRecords(dcvRecords);
        return;
      case ZeroSslCancelOutcome.BeingIssued:
        throw new BadRequestError({
          message: `ZeroSSL is currently issuing certificate ${certificateId}, so it cannot be cancelled right now. Wait for issuance to complete and revoke it instead.`
        });
      case ZeroSslCancelOutcome.AlreadyIssued:
        throw new BadRequestError({
          message: `ZeroSSL already issued certificate ${certificateId}, so it cannot be cancelled. It will be attached on the next check.`
        });
      case ZeroSslCancelOutcome.CannotCancel:
        throw new BadRequestError({
          message: `ZeroSSL certificate ${certificateId} cannot be cancelled right now${result.status ? ` (status: "${result.status}")` : ""}.`
        });
      case ZeroSslCancelOutcome.Retryable:
        throw new BadRequestError({
          message: `ZeroSSL could not cancel certificate ${certificateId} right now. Try again later.`
        });
      case ZeroSslCancelOutcome.ApiError:
        throw new BadRequestError({ message: result.error.message });
      default: {
        const exhaustive: never = result;
        throw new Error(`Unhandled ZeroSSL cancel outcome: ${String(exhaustive)}`);
      }
    }
  };

  const cancelOrderBestEffort = async ({
    caId,
    certificateId
  }: {
    caId: string;
    certificateId: string;
  }): Promise<{ cancelled: boolean; outcome: ZeroSslCancelOutcome }> => {
    try {
      const { client } = await getZeroSslClientForCa({
        caId,
        certificateAuthorityDAL,
        appConnectionDAL,
        kmsDataKeyService,
        timeoutMs: ZEROSSL_CANCEL_BEST_EFFORT_TIMEOUT_MS
      });
      const result = await attemptZeroSslOrderCancel(client, caId, certificateId);
      if (
        result.outcome === ZeroSslCancelOutcome.Cancelled ||
        result.outcome === ZeroSslCancelOutcome.AlreadyTerminal
      ) {
        return { cancelled: true, outcome: result.outcome };
      }
      logger.warn(
        `Best-effort ZeroSSL order cancellation did not cancel order [caId=${caId}] [zerosslCertificateId=${certificateId}] [outcome=${result.outcome}]`
      );
      return { cancelled: false, outcome: result.outcome };
    } catch (error) {
      logger.warn(
        `Best-effort ZeroSSL order cancellation failed [caId=${caId}] [zerosslCertificateId=${certificateId}]: ${error instanceof Error ? error.message : String(error)}`
      );
      return { cancelled: false, outcome: ZeroSslCancelOutcome.Error };
    }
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
    const { client } = await getZeroSslClientForCa({
      caId,
      certificateAuthorityDAL,
      appConnectionDAL,
      kmsDataKeyService
    });

    const cert = await certificateDAL.findOneLiveFirst({ caId, serialNumber });
    if (!cert) {
      throw new NotFoundError({
        message: `Certificate not found for revocation [caId=${caId}] [serialNumber=${serialNumber}]`
      });
    }

    const parsedMetadata = ZeroSslExternalMetadataSchema.safeParse(cert.externalMetadata);
    if (!parsedMetadata.success) {
      throw new BadRequestError({
        message: `Certificate has no ZeroSSL reference in externalMetadata and cannot be revoked at ZeroSSL [certificateId=${cert.id}]`
      });
    }
    const { certificateId } = parsedMetadata.data;

    try {
      await client.revokeCertificate(certificateId, mapCrlReasonToZeroSslReason(reason));
    } catch (error) {
      const current = await client.getCertificate(certificateId).catch((readError: unknown) => {
        logger.warn(
          `Failed to read ZeroSSL certificate status after a failed revoke [caId=${caId}] [certificateId=${cert.id}] [zerosslCertificateId=${certificateId}]: ${readError instanceof Error ? readError.message : String(readError)}`
        );
        return null;
      });
      if (current?.status?.toLowerCase() === ZeroSslCertificateStatus.Revoked) {
        const alreadyRevoked = error instanceof ZeroSslApiError && error.code !== undefined;
        logger.info(
          `ZeroSSL certificate revoked upstream after a failed revoke, treating as success [caId=${caId}] [certificateId=${cert.id}] [zerosslCertificateId=${certificateId}] [alreadyRevoked=${alreadyRevoked}]`
        );
        return { alreadyRevoked };
      }
      if (error instanceof ZeroSslApiError) {
        throw mapZeroSslRevokeError(error, certificateId);
      }
      throw error;
    }

    logger.info(
      `ZeroSSL certificate revocation submitted [caId=${caId}] [certificateId=${cert.id}] [zerosslCertificateId=${certificateId}] [reason=${reason}]`
    );
    return { alreadyRevoked: false };
  };

  return {
    createCertificateAuthority,
    updateCertificateAuthority,
    listCertificateAuthorities,
    orderCertificate,
    persistAndAttachIssuedCertificate,
    provisionAndVerifyCnameDcv,
    ensureDcvRecords,
    cleanupDcvRecords,
    retryDcvCleanup,
    cancelPendingRequest,
    cancelOrderBestEffort,
    revokeCertificate
  };
};

export type TZeroSslCertificateAuthorityFns = ReturnType<typeof ZeroSslCertificateAuthorityFns>;
