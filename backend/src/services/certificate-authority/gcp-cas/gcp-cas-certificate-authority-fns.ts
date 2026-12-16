import * as x509 from "@peculiar/x509";
import { AxiosError, isAxiosError } from "axios";
import { v4 as uuidv4 } from "uuid";

import { TableName } from "@app/db/schemas";
import type { TActorContext } from "@app/domains/lib/actor-context";
import { TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";
import { TKmsDataKeyService, TKmsKeyService } from "@app/domains/platform/kms-core/ce/module";
import { keyAlgorithmToAlgCfg } from "@app/lib/certificates/x509-fns";
import { isRetryableRequestError, request } from "@app/lib/config/request";
import { crypto } from "@app/lib/crypto/cryptography";
import { BadRequestError, GatewayTimeoutError, InternalServerError, NotFoundError } from "@app/lib/errors";
import { ProcessedPermissionRules } from "@app/lib/knex/permission-filter-utils";
import { logger } from "@app/lib/logger";
import { ms } from "@app/lib/ms";
import { TAppConnectionDALFactory } from "@app/services/app-connection/app-connection-dal";
import { AppConnection } from "@app/services/app-connection/app-connection-enums";
import { decryptAppConnection } from "@app/services/app-connection/app-connection-fns";
import { TAppConnectionServiceFactory } from "@app/services/app-connection/app-connection-service";
import {
  describeGoogleApiMessage,
  isGcpServiceDisabledError,
  TGoogleApiError
} from "@app/services/app-connection/gcp/gcp-connection-errors";
import { getGcpConnectionAuthToken } from "@app/services/app-connection/gcp/gcp-connection-fns";
import { TGcpConnection, TGcpConnectionAuthDeps } from "@app/services/app-connection/gcp/gcp-connection-types";
import {
  CERT_EXTENDED_KEY_USAGES,
  mapLegacyExtendedKeyUsageToStandard,
  mapLegacyKeyUsageToStandard
} from "@app/services/certificate-common/certificate-constants";
import { parseCsr } from "@app/services/certificate-common/certificate-csr-utils";
import {
  CaOrderOutcomeUnknownError,
  CertificateRequestCancelledError,
  ExternalCaPendingError,
  RetryableCaError
} from "@app/services/certificate-common/certificate-request-errors";
import { GcpCasExternalMetadataSchema } from "@app/services/certificate-common/external-metadata-schemas";
import { TCertificateBodyDALFactory } from "@app/services/certificate/certificate-body-dal";
import { TCertificateDALFactory } from "@app/services/certificate/certificate-dal";
import {
  extractExternallyIssuedCertificateFields,
  linkRenewedCertificate
} from "@app/services/certificate/certificate-fns";
import { TCertificateSecretDALFactory } from "@app/services/certificate/certificate-secret-dal";
import {
  CertExtendedKeyUsage,
  CertKeyAlgorithm,
  CertKeyUsage,
  CertStatus,
  CertSubjectAlternativeNameType,
  CrlReason
} from "@app/services/certificate/certificate-types";
import { IntegrationUrls } from "@app/services/integration-auth/integration-list";

import { TCertificateAuthorityDALFactory } from "../certificate-authority-dal";
import { CaStatus, CaType } from "../certificate-authority-enums";
import {
  caAppConnectionNotFoundError,
  caTlsVerificationError,
  caTlsVerificationErrorCode,
  caTypeMismatchError,
  duplicateCaNameError,
  externalCaNotSavedError,
  isCaRequestNeverSent
} from "../certificate-authority-errors";
import { extractDnParts } from "../certificate-authority-fns";
import { TExternalCertificateAuthorityDALFactory } from "../external-certificate-authority-dal";
import {
  CRL_REASON_TO_GCP_CAS_REVOCATION_REASON,
  GCP_CAS_EXTENDED_KEY_USAGE_OPTION,
  GCP_CAS_KEY_USAGE_OPTION,
  GCP_CAS_READ_BACK_WAIT_LIMIT_MS,
  GCP_CAS_REQUEST_TIMEOUT_MS,
  GcpCasPoolTier,
  TGcpCasExtendedKeyUsageOption,
  TGcpCasKeyUsageOption
} from "./gcp-cas-certificate-authority-enums";
import {
  TCreateGcpCasCertificateAuthorityDTO,
  TGcpCasCertificate,
  TGcpCasCertificateAuthority,
  TGcpCasCertificateOrderResume,
  TUpdateGcpCasCertificateAuthorityDTO
} from "./gcp-cas-certificate-authority-types";
import {
  buildGcpCasCertificateId,
  buildGcpCasIssueRequestId,
  getGcpCasProjectFromResourceName,
  isValidGcpCasCertificateName,
  resolveGcpCasPoolTier,
  TGcpCasPool
} from "./gcp-cas-certificate-authority-validators";

export type TGcpCasOperation = "checkPool" | "listCas" | "issue" | "readCertificate" | "revoke";

// A hint names only causes that can hold for its call. Every call but checkPool uses a pool name Google accepted when
// the CA was saved, so only checkPool's hints question the name.
const GCP_CAS_OPERATIONS: Record<
  TGcpCasOperation,
  {
    action: string;
    resourceLabel: "CA pool" | "certificate";
    deniedHint: string;
    notFoundHint: string;
    // Follows a 403 or a refusal, after which the certificate still exists at Google with no copy in Infisical.
    issuedNote?: string;
  }
> = {
  checkPool: {
    action: "check",
    resourceLabel: "CA pool",
    deniedHint:
      "Check that the project and location in the CA pool name exist. Google answers this way when either doesn't. Also check that the connection's service account has privateca.caPools.get on the CA pool, and that no VPC Service Controls perimeter blocks Infisical.",
    notFoundHint: "Check the project, location and pool ID in the CA pool name."
  },
  listCas: {
    action: "list certificate authorities in",
    resourceLabel: "CA pool",
    deniedHint:
      "Check that the connection's service account has privateca.certificateAuthorities.list on the CA pool, and that no VPC Service Controls perimeter blocks Infisical.",
    notFoundHint: "Check the project, location and pool ID in the CA pool name."
  },
  issue: {
    action: "issue a certificate from",
    resourceLabel: "CA pool",
    deniedHint:
      "Check that the connection's service account has privateca.certificates.create on the CA pool and that no VPC Service Controls perimeter blocks Infisical.",
    notFoundHint:
      "The pool may have been deleted since this certificate authority was saved. Update the certificate authority to use an existing CA pool."
  },
  readCertificate: {
    action: "read",
    resourceLabel: "certificate",
    deniedHint:
      "Check that the connection's service account has privateca.certificates.get on the CA pool and that no VPC Service Controls perimeter blocks Infisical.",
    notFoundHint: "It may have been deleted along with its CA pool.",
    issuedNote:
      "Google Cloud CA Service already issued this certificate. Revoke it there if you won't use it, then request the certificate again."
  },
  revoke: {
    action: "revoke",
    resourceLabel: "certificate",
    deniedHint:
      "Check that the connection's service account has privateca.certificates.update on the CA pool and that no VPC Service Controls perimeter blocks Infisical.",
    notFoundHint: "It may have been deleted along with its CA pool."
  }
};

const getGoogleErrorStatus = (error: unknown) =>
  isAxiosError(error) ? (error.response?.data as TGoogleApiError | undefined)?.error?.status : undefined;

const isGcpCasAlreadyExistsError = (error: unknown) =>
  isAxiosError(error) && error.response?.status === 409 && getGoogleErrorStatus(error) === "ALREADY_EXISTS";

// Turns a failed call to Google into an error a user can act on: Google refusing the request is a 400 naming what to
// fix, and Google being unavailable (429, 5xx, ABORTED, network) is a 5xx that says to try again. The request client
// has already retried the transient ones by then.
export const toGcpCasError = (error: unknown, operation: TGcpCasOperation, resourceName: string): Error => {
  if (!isAxiosError(error)) {
    return error instanceof Error ? error : new InternalServerError({ error });
  }

  const { action, resourceLabel, deniedHint, notFoundHint, issuedNote } = GCP_CAS_OPERATIONS[operation];
  const target = `${resourceLabel} '${resourceName}'`;
  const withIssuedNote = (message: string) => (issuedNote ? `${message} ${issuedNote}` : message);
  const status = error.response?.status;
  const body = error.response?.data as TGoogleApiError | undefined;
  const googleStatus = body?.error?.status;
  const rawGoogleMessage = body?.error?.message || error.message || "No details returned";
  const googleMessage = describeGoogleApiMessage(rawGoogleMessage);

  logger.warn(
    { operation, resourceName, httpStatus: status, googleStatus, googleMessage: rawGoogleMessage, code: error.code },
    `Google Cloud CA Service request failed [resourceName=${resourceName}]`
  );

  if (!status) {
    if (error.code === AxiosError.ECONNABORTED || error.code === AxiosError.ETIMEDOUT) {
      return new GatewayTimeoutError({
        message: `Google Cloud CA Service did not respond within ${GCP_CAS_REQUEST_TIMEOUT_MS / 1000} seconds when Infisical tried to ${action} ${target}. Try again shortly.`
      });
    }
    return new InternalServerError({
      message: `Infisical could not reach Google Cloud CA Service (${IntegrationUrls.GCP_PRIVATE_CA_SERVICE_NAME}${error.code ? `, ${error.code}` : ""}) to ${action} ${target}. This is usually temporary. Try again shortly, and if it keeps failing, ask your instance administrator to check that Infisical can reach ${IntegrationUrls.GCP_PRIVATE_CA_SERVICE_NAME}.`
    });
  }

  if (status === 429 || status >= 500 || googleStatus === "ABORTED") {
    return new InternalServerError({
      message: `Google Cloud CA Service could not ${action} ${target} (HTTP ${status}${googleStatus ? ` ${googleStatus}` : ""}). This is a temporary problem on Google's side, not your configuration. Try again shortly.`
    });
  }

  if (status === 401) {
    return new BadRequestError({
      message: `Google rejected the GCP connection's credentials when Infisical tried to ${action} ${target}. Check the GCP connection under App Connections, then try again.`
    });
  }

  if (status === 403) {
    if (isGcpServiceDisabledError(body, googleMessage)) {
      return new BadRequestError({
        message: `The Certificate Authority Service API (${IntegrationUrls.GCP_PRIVATE_CA_SERVICE_NAME}) is not enabled on GCP project '${getGcpCasProjectFromResourceName(resourceName)}'. Enable it in the Google Cloud console, then try again.`
      });
    }
    return new BadRequestError({
      message: withIssuedNote(
        `Google denied the GCP connection permission to ${action} ${target}: ${googleMessage}. ${deniedHint}`
      )
    });
  }

  if (status === 404) {
    return new BadRequestError({ message: `Google Cloud CA Service has no ${target}. ${notFoundHint}` });
  }

  return new BadRequestError({
    message: withIssuedNote(
      `Google Cloud CA Service refused to ${action} ${target} (${googleStatus ?? `HTTP ${status}`}): ${googleMessage}.`
    )
  });
};

type TGcpCasFailureKind = "neverSent" | "tlsVerification" | "throttled" | "unanswered" | "alreadyExists" | "refused";

// A 429 or ABORTED means Google turned the request away without acting on it. A missing answer or a 5xx can come
// after Google issued the certificate.
const classifyGcpCasFailure = (error: unknown): TGcpCasFailureKind => {
  if (isCaRequestNeverSent(error)) return "neverSent";
  if (caTlsVerificationErrorCode(error)) return "tlsVerification";
  if (!isAxiosError(error)) return "refused";
  const status = error.response?.status;
  if (status === undefined || status >= 500) return "unanswered";
  if (status === 429 || getGoogleErrorStatus(error) === "ABORTED") return "throttled";
  if (isGcpCasAlreadyExistsError(error)) return "alreadyExists";
  return "refused";
};

const GCP_CAS_FAILURE_MAY_HAVE_ISSUED: Record<TGcpCasFailureKind, boolean> = {
  neverSent: false,
  throttled: false,
  tlsVerification: false,
  unanswered: true,
  alreadyExists: true,
  refused: false
};

const mayHaveIssued = (error: unknown) => GCP_CAS_FAILURE_MAY_HAVE_ISSUED[classifyGcpCasFailure(error)];

type TGcpCasCreateOutcome = "retry" | "outcomeUnknown" | "tlsError" | "readBack" | "noCopy" | "refuse";

// An Enterprise pool keeps the certificate under the certificateId Infisical derives from the request, so asking
// again either creates it or answers ALREADY_EXISTS. A DevOps pool ignores certificateId and issues a second
// certificate for a repeated requestId (measured on a real DevOps pool; Google doesn't document it).
const GCP_CAS_CREATE_OUTCOME: Record<TGcpCasFailureKind, Record<GcpCasPoolTier, TGcpCasCreateOutcome>> = {
  neverSent: { [GcpCasPoolTier.ENTERPRISE]: "retry", [GcpCasPoolTier.DEVOPS]: "retry" },
  throttled: { [GcpCasPoolTier.ENTERPRISE]: "retry", [GcpCasPoolTier.DEVOPS]: "retry" },
  tlsVerification: { [GcpCasPoolTier.ENTERPRISE]: "tlsError", [GcpCasPoolTier.DEVOPS]: "tlsError" },
  unanswered: { [GcpCasPoolTier.ENTERPRISE]: "retry", [GcpCasPoolTier.DEVOPS]: "outcomeUnknown" },
  alreadyExists: { [GcpCasPoolTier.ENTERPRISE]: "readBack", [GcpCasPoolTier.DEVOPS]: "noCopy" },
  refused: { [GcpCasPoolTier.ENTERPRISE]: "refuse", [GcpCasPoolTier.DEVOPS]: "refuse" }
};

const gcpCasCreateOutcome = (error: unknown, tier: GcpCasPoolTier) =>
  GCP_CAS_CREATE_OUTCOME[classifyGcpCasFailure(error)][tier];

// The shared client resends a POST after a 5xx or a dropped connection, so the create call allows that only where
// a job retry would be allowed too.
const gcpCasCreateRetryCondition = (tier: GcpCasPoolTier) => (error: AxiosError) =>
  isRetryableRequestError(error) && gcpCasCreateOutcome(error, tier) === "retry";

const describeGcpCasFailure = (error: unknown) => {
  if (isAxiosError(error) && error.response) {
    const googleStatus = getGoogleErrorStatus(error);
    return `HTTP ${error.response.status}${googleStatus ? ` ${googleStatus}` : ""}`;
  }
  const failure = error as { code?: unknown; cause?: { code?: unknown } } | null | undefined;
  const code = caTlsVerificationErrorCode(error) ?? failure?.code ?? failure?.cause?.code;
  if (code === AxiosError.ECONNABORTED) return `no answer within ${GCP_CAS_REQUEST_TIMEOUT_MS / 1000} seconds`;
  return typeof code === "string" ? code : "no answer";
};

const toGcpCasCreateError = (
  error: unknown,
  outcome: Exclude<TGcpCasCreateOutcome, "readBack">,
  {
    caPoolName,
    certificateName,
    earlierSendMayHaveIssued
  }: { caPoolName: string; certificateName: string; earlierSendMayHaveIssued: boolean }
): Error => {
  const kind = classifyGcpCasFailure(error);
  const reason = describeGcpCasFailure(error);
  const earlierSendNote = earlierSendMayHaveIssued
    ? ` An earlier attempt may have issued certificate '${certificateName}'. Revoke it in Google Cloud CA Service if you won't use it.`
    : "";
  if (outcome !== "refuse") {
    logger.warn(
      {
        caPoolName,
        kind,
        outcome,
        earlierSendMayHaveIssued,
        httpStatus: isAxiosError(error) ? error.response?.status : undefined,
        googleStatus: getGoogleErrorStatus(error),
        code: (error as { code?: unknown } | null | undefined)?.code
      },
      `Google Cloud CA Service certificate create failed [caPoolName=${caPoolName}] [kind=${kind}] [outcome=${outcome}]`
    );
  }

  switch (outcome) {
    case "retry":
      if (kind === "neverSent") {
        return new RetryableCaError(
          `Infisical could not reach Google Cloud CA Service (${reason}) to issue a certificate from CA pool '${caPoolName}'.${earlierSendNote}`
        );
      }
      if (kind === "throttled") {
        return new RetryableCaError(
          `Google Cloud CA Service turned the certificate request for CA pool '${caPoolName}' away for now (${reason}).${earlierSendNote}`
        );
      }
      return new RetryableCaError(
        `Google Cloud CA Service didn't confirm the certificate request for CA pool '${caPoolName}' (${reason}). If it issued the certificate, it's '${certificateName}'.`
      );
    case "outcomeUnknown":
      return new CaOrderOutcomeUnknownError(
        `Google Cloud CA Service didn't confirm the certificate request for CA pool '${caPoolName}' (${reason}). It may have issued the certificate, but a DevOps tier pool keeps no copy Infisical can read back, so Infisical didn't ask again in case that issued a second one. Request the certificate again if you still need it.`
      );
    case "tlsError":
      if (earlierSendMayHaveIssued) {
        return new BadRequestError({
          message: `Infisical couldn't verify the HTTPS certificate of Google Cloud CA Service (${reason}) when it tried to send the certificate request for CA pool '${caPoolName}' again.${earlierSendNote}`
        });
      }
      return caTlsVerificationError("Google Cloud CA Service", error) ?? toGcpCasError(error, "issue", caPoolName);
    case "noCopy":
      return new BadRequestError({
        message: `Google Cloud CA Service may already have issued this certificate from CA pool '${caPoolName}', but a DevOps tier pool keeps no copy Infisical can read back. Request the certificate again.`
      });
    case "refuse": {
      const refusal = toGcpCasError(error, "issue", caPoolName);
      refusal.message += earlierSendNote;
      return refusal;
    }
    default: {
      const unhandled: never = outcome;
      return unhandled;
    }
  }
};

const gcpCasOrderInOtherPoolError = (
  { sentToPool, certificateName }: { sentToPool: string; certificateName?: string },
  { caPoolName, tier, certificateId }: { caPoolName: string; tier: GcpCasPoolTier; certificateId: string }
) => {
  if (certificateName) {
    return new BadRequestError({
      message: `This certificate authority now points to a different CA pool than the one certificate '${certificateName}' was issued from. Revoke it there if you won't use it, then request the certificate again.`
    });
  }
  const sent = `An earlier attempt sent the certificate request to CA pool '${sentToPool}', but this certificate authority now points to CA pool '${caPoolName}'.`;
  return new BadRequestError({
    message:
      tier === GcpCasPoolTier.ENTERPRISE
        ? `${sent} If Google Cloud CA Service issued it, it's certificate '${sentToPool}/certificates/${certificateId}'. Revoke it there if you won't use it, then request the certificate again.`
        : `${sent} Google Cloud CA Service may have issued the certificate there, but a DevOps tier pool keeps no copy Infisical can read back. Request the certificate again if you still need it.`
  });
};

type TGcpCasReadBackOutcome = "wait" | "tlsError" | "refuse";

// The certificate exists at Google by the time it is read back, so a failure that may pass waits instead of ending
// the request.
const GCP_CAS_READ_BACK_OUTCOME: Record<TGcpCasFailureKind, TGcpCasReadBackOutcome> = {
  neverSent: "wait",
  throttled: "wait",
  unanswered: "wait",
  tlsVerification: "tlsError",
  alreadyExists: "refuse",
  refused: "refuse"
};

const toGcpCasReadBackError = (
  error: unknown,
  certificateName: string,
  mode: "readBack" | "probe" = "readBack"
): Error => {
  const outcome = GCP_CAS_READ_BACK_OUTCOME[classifyGcpCasFailure(error)];
  const reason = describeGcpCasFailure(error);
  const waitMinutes = GCP_CAS_READ_BACK_WAIT_LIMIT_MS / 60_000;
  switch (outcome) {
    case "wait":
      logger.warn(
        { certificateName, reason, mode },
        `Google Cloud CA Service certificate ${mode === "probe" ? "existence check" : "read back"} failed, waiting [certificateName=${certificateName}]`
      );
      return new ExternalCaPendingError({
        message:
          mode === "probe"
            ? `Waiting to check whether Google Cloud CA Service already issued certificate '${certificateName}' (${reason})`
            : `Waiting to read certificate '${certificateName}' back from Google Cloud CA Service (${reason})`,
        timeoutMessage:
          mode === "probe"
            ? `Infisical couldn't check within ${waitMinutes} minutes whether Google Cloud CA Service already issued certificate '${certificateName}' (${reason}). If it exists in Google Cloud CA Service and you won't use it, revoke it, then request the certificate again.`
            : `Google Cloud CA Service issued certificate '${certificateName}', but Infisical couldn't read it back within ${waitMinutes} minutes (${reason}). Revoke it in Google Cloud CA Service if you won't use it, then request the certificate again.`,
        waitLimitMs: GCP_CAS_READ_BACK_WAIT_LIMIT_MS
      });
    case "tlsError":
      return new BadRequestError({
        message:
          mode === "probe"
            ? `Infisical couldn't verify the HTTPS certificate of Google Cloud CA Service (${reason}) to check whether certificate '${certificateName}' was already issued. If it exists in Google Cloud CA Service and you won't use it, revoke it, then request the certificate again.`
            : `Google Cloud CA Service issued certificate '${certificateName}', but Infisical couldn't verify the HTTPS certificate of Google Cloud CA Service (${reason}) to read it back. Revoke it in Google Cloud CA Service if you won't use it, then request the certificate again.`
      });
    case "refuse":
      return toGcpCasError(error, "readCertificate", certificateName);
    default: {
      const unhandled: never = outcome;
      return unhandled;
    }
  }
};

const gcpCasRequestConfig = (accessToken: string) => ({
  headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/json" },
  timeout: GCP_CAS_REQUEST_TIMEOUT_MS
});

const gcpCasUrl = (path: string) => `${IntegrationUrls.GCP_PRIVATE_CA_URL}/v1/${path}`;

const getGcpCasResource = async <T>(accessToken: string, resourceName: string) => {
  const { data } = await request.get<T>(gcpCasUrl(resourceName), gcpCasRequestConfig(accessToken));
  return data;
};

export type TGcpCasSubject = {
  commonName?: string;
  countryCode?: string;
  organization?: string;
  organizationalUnit?: string;
  locality?: string;
  province?: string;
};

// A CSR's subject wins over the request fields, as it does for AWS Private CA.
export const buildGcpCasSubject = ({
  csr,
  commonName,
  organization,
  organizationalUnit,
  country,
  state,
  locality
}: {
  csr?: x509.Pkcs10CertificateRequest;
  commonName?: string;
  organization?: string;
  organizationalUnit?: string;
  country?: string;
  state?: string;
  locality?: string;
}): TGcpCasSubject => {
  const parts = csr
    ? extractDnParts(csr.subjectName)
    : { commonName, organization, ou: organizationalUnit, country, province: state, locality };

  const subject: TGcpCasSubject = {};
  if (parts.commonName) subject.commonName = parts.commonName;
  if (parts.country) subject.countryCode = parts.country;
  if (parts.organization) subject.organization = parts.organization;
  if (parts.ou) subject.organizationalUnit = parts.ou;
  if (parts.locality) subject.locality = parts.locality;
  if (parts.province) subject.province = parts.province;
  return subject;
};

export type TGcpCasSubjectAltNames = {
  dnsNames?: string[];
  ipAddresses?: string[];
  emailAddresses?: string[];
  uris?: string[];
};

const GCP_CAS_SAN_FIELD: Partial<Record<CertSubjectAlternativeNameType, keyof TGcpCasSubjectAltNames>> = {
  [CertSubjectAlternativeNameType.DNS_NAME]: "dnsNames",
  [CertSubjectAlternativeNameType.IP_ADDRESS]: "ipAddresses",
  [CertSubjectAlternativeNameType.EMAIL]: "emailAddresses",
  [CertSubjectAlternativeNameType.URI]: "uris"
};

export const buildGcpCasSubjectAltNames = (
  altNames: Array<{ type: CertSubjectAlternativeNameType; value: string }>
): TGcpCasSubjectAltNames =>
  altNames.reduce<TGcpCasSubjectAltNames>((sans, san) => {
    const field = GCP_CAS_SAN_FIELD[san.type];
    if (!field) {
      throw new BadRequestError({
        message: `Infisical can't request a ${san.type === CertSubjectAlternativeNameType.UPN ? "UPN" : `'${san.type}'`} subject alternative name from Google Cloud CA Service. Use DNS names, IP addresses, email addresses or URIs.`
      });
    }
    return { ...sans, [field]: [...(sans[field] ?? []), san.value] };
  }, {});

// Called by the order API and on approval, so an unsupported name is a 400 rather than a failed job.
export const validateGcpCasIssuanceInputs = ({
  altNames
}: {
  altNames?: Array<{ type: CertSubjectAlternativeNameType; value: string }> | null;
}) => {
  buildGcpCasSubjectAltNames(altNames ?? []);
};

const GCP_CAS_TIER_WITH_ARTICLE: Record<GcpCasPoolTier, string> = {
  [GcpCasPoolTier.ENTERPRISE]: "an Enterprise",
  [GcpCasPoolTier.DEVOPS]: "a DevOps"
};

const oidToObjectIdPath = (oid: string) => oid.split(".").map((arc) => Number(arc));

export type TGcpCasKeyUsage = {
  baseKeyUsage?: Partial<Record<TGcpCasKeyUsageOption, true>>;
  extendedKeyUsage?: Partial<Record<TGcpCasExtendedKeyUsageOption, true>>;
  unknownExtendedKeyUsages?: Array<{ objectIdPath: number[] }>;
};

// Empty groups are left out: a key usage extension with no bit set is invalid (RFC 5280, 4.2.1.3).
export const buildGcpCasKeyUsage = ({
  keyUsages,
  extendedKeyUsages
}: {
  keyUsages: string[];
  extendedKeyUsages: string[];
}): TGcpCasKeyUsage | undefined => {
  const baseKeyUsage = Object.fromEntries(
    keyUsages.map((usage) => [GCP_CAS_KEY_USAGE_OPTION[mapLegacyKeyUsageToStandard(usage)], true as const])
  );

  const standardExtendedKeyUsages = extendedKeyUsages.map(mapLegacyExtendedKeyUsageToStandard);
  const extendedKeyUsage = Object.fromEntries(
    standardExtendedKeyUsages.flatMap((usage) => {
      const option = GCP_CAS_EXTENDED_KEY_USAGE_OPTION[usage];
      return option ? [[option, true as const]] : [];
    })
  );
  const unknownExtendedKeyUsages = standardExtendedKeyUsages
    .filter((usage) => !GCP_CAS_EXTENDED_KEY_USAGE_OPTION[usage])
    .map((usage) => ({ objectIdPath: oidToObjectIdPath(CERT_EXTENDED_KEY_USAGES[usage].oid) }));

  const keyUsage: TGcpCasKeyUsage = {
    ...(Object.keys(baseKeyUsage).length > 0 && { baseKeyUsage }),
    ...(Object.keys(extendedKeyUsage).length > 0 && { extendedKeyUsage }),
    ...(unknownExtendedKeyUsages.length > 0 && { unknownExtendedKeyUsages })
  };

  return Object.keys(keyUsage).length > 0 ? keyUsage : undefined;
};

export const buildGcpCasCaOptions = (basicConstraints?: { isCA: boolean; pathLength?: number | null } | null) => {
  if (!basicConstraints?.isCA) {
    return { isCa: false };
  }
  return {
    isCa: true,
    ...(basicConstraints.pathLength != null && { maxIssuerPathLength: basicConstraints.pathLength })
  };
};

export const buildGcpCasPublicKey = (spkiPem: string) => ({
  format: "PEM" as const,
  key: Buffer.from(spkiPem).toString("base64")
});

export const buildGcpCasLifetime = (ttl: string) => {
  const durationMs = ms(ttl);
  if (!durationMs || durationMs <= 0) {
    throw new BadRequestError({ message: `Invalid TTL '${ttl}'. Use a duration such as '30d', '12h', or '1y'.` });
  }
  return `${Math.max(1, Math.floor(durationMs / 1000))}s`;
};

export const buildGcpCasCertificateRequestBody = ({
  ttl,
  subject,
  altNames,
  keyUsages,
  extendedKeyUsages,
  basicConstraints,
  publicKeyPem
}: {
  ttl: string;
  subject: TGcpCasSubject;
  altNames: Array<{ type: CertSubjectAlternativeNameType; value: string }>;
  keyUsages: string[];
  extendedKeyUsages: string[];
  basicConstraints?: { isCA: boolean; pathLength?: number | null } | null;
  publicKeyPem: string;
}) => {
  const subjectAltName = buildGcpCasSubjectAltNames(altNames);
  const keyUsage = buildGcpCasKeyUsage({ keyUsages, extendedKeyUsages });

  return {
    lifetime: buildGcpCasLifetime(ttl),
    config: {
      subjectConfig: {
        subject,
        ...(Object.keys(subjectAltName).length > 0 && { subjectAltName })
      },
      publicKey: buildGcpCasPublicKey(publicKeyPem),
      x509Config: {
        ...(keyUsage && { keyUsage }),
        caOptions: buildGcpCasCaOptions(basicConstraints)
      }
    }
  };
};

const toSpkiDer = (publicKey: x509.PublicKey) =>
  crypto.nativeCrypto
    .createPublicKey({ key: Buffer.from(publicKey.rawData), format: "der", type: "spki" })
    .export({ format: "der", type: "spki" });

const spkiDerToPem = (spkiDer: Buffer) =>
  crypto.nativeCrypto
    .createPublicKey({ key: spkiDer, format: "der", type: "spki" })
    .export({ format: "pem", type: "spki" })
    .toString();

export const castDbEntryToGcpCasCertificateAuthority = (
  ca: Awaited<ReturnType<TCertificateAuthorityDALFactory["findByIdWithAssociatedCa"]>>
): TGcpCasCertificateAuthority => {
  if (!ca.externalCa?.id) {
    throw new BadRequestError({ message: "Malformed Google Cloud CA Service certificate authority" });
  }

  if (!ca.externalCa.appConnectionId) {
    throw new BadRequestError({
      message: "GCP app connection ID is missing from certificate authority configuration"
    });
  }

  const configuration = ca.externalCa.configuration as { caPoolName?: string; tier?: GcpCasPoolTier };

  if (!configuration?.caPoolName || !configuration.tier) {
    throw new BadRequestError({
      message: "Google Cloud CA Service configuration is incomplete: the CA pool name or tier is missing"
    });
  }

  return {
    id: ca.id,
    type: CaType.GCP_CAS,
    enableDirectIssuance: ca.enableDirectIssuance,
    hasDeleteProtection: ca.hasDeleteProtection,
    name: ca.name,
    projectId: ca.projectId,
    configuration: {
      appConnectionId: ca.externalCa.appConnectionId,
      caPoolName: configuration.caPoolName,
      tier: configuration.tier
    },
    status: ca.status as CaStatus
  };
};

type TGcpCasCertificateAuthorityFnsDeps = {
  appConnectionDAL: Pick<TAppConnectionDALFactory, "findById" | "update">;
  appConnectionService: Pick<TAppConnectionServiceFactory, "validateAppConnectionUsageById">;
  certificateAuthorityDAL: Pick<
    TCertificateAuthorityDALFactory,
    "create" | "transaction" | "findByIdWithAssociatedCa" | "updateById" | "findWithAssociatedCa"
  >;
  externalCertificateAuthorityDAL: Pick<TExternalCertificateAuthorityDALFactory, "create" | "update">;
  certificateDAL: Pick<
    TCertificateDALFactory,
    "create" | "findById" | "findOneLiveFirst" | "transaction" | "updateById"
  >;
  certificateBodyDAL: Pick<TCertificateBodyDALFactory, "create">;
  certificateSecretDAL: Pick<TCertificateSecretDALFactory, "create">;
  kmsDataKeyService: TKmsDataKeyService;
  kmsKeyService: TKmsKeyService;
  instanceConfigService: TInstanceConfigService;
  oidcIssuerService: TGcpConnectionAuthDeps["oidcIssuerService"];
};

export const GcpCasCertificateAuthorityFns = ({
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
  oidcIssuerService
}: TGcpCasCertificateAuthorityFnsDeps) => {
  const authDeps: TGcpConnectionAuthDeps = {
    appConnectionDAL,
    kmsDataKeyService,
    oidcIssuerService,
    instanceConfigService
  };

  const getAccessTokenForConnection = async (appConnectionId: string) => {
    const appConnection = await appConnectionDAL.findById(appConnectionId);
    if (!appConnection) {
      throw caAppConnectionNotFoundError(appConnectionId, AppConnection.GCP);
    }
    const connection = (await decryptAppConnection(appConnection, kmsDataKeyService)) as TGcpConnection;
    return getGcpConnectionAuthToken(connection, authDeps);
  };

  const validateConnectionForProject = async (appConnectionId: string, projectId: string, actor: TActorContext) => {
    const appConnection = await appConnectionDAL.findById(appConnectionId);
    if (!appConnection || appConnection.orgId !== actor.org.id) {
      throw caAppConnectionNotFoundError(appConnectionId, AppConnection.GCP);
    }

    if (appConnection.app !== AppConnection.GCP) {
      throw new BadRequestError({
        message: `App connection with ID '${appConnectionId}' is not a GCP connection`
      });
    }

    return (await appConnectionService.validateAppConnectionUsageById(
      AppConnection.GCP,
      { connectionId: appConnectionId, projectId },
      actor
    )) as TGcpConnection;
  };

  const checkCaPool = async (connection: TGcpConnection, caPoolName: string) => {
    const accessToken = await getGcpConnectionAuthToken(connection, authDeps);

    let pool: TGcpCasPool;
    try {
      pool = await getGcpCasResource<TGcpCasPool>(accessToken, caPoolName);
    } catch (error) {
      throw toGcpCasError(error, "checkPool", caPoolName);
    }

    const tier = resolveGcpCasPoolTier(caPoolName, pool);

    let caList: { certificateAuthorities?: Array<{ state?: string }> };
    try {
      ({ data: caList } = await request.get<{ certificateAuthorities?: Array<{ state?: string }> }>(
        gcpCasUrl(`${caPoolName}/certificateAuthorities`),
        {
          ...gcpCasRequestConfig(accessToken),
          params: { filter: 'state="ENABLED"', pageSize: 1 }
        }
      ));
    } catch (error) {
      throw toGcpCasError(error, "listCas", caPoolName);
    }

    if (!caList.certificateAuthorities?.some((ca) => ca.state === "ENABLED")) {
      throw new BadRequestError({
        message: `CA pool '${caPoolName}' has no enabled certificate authorities in Google Cloud CA Service. Enable a CA in the pool, then try again.`
      });
    }

    return tier;
  };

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
    configuration: TCreateGcpCasCertificateAuthorityDTO["configuration"];
    actor: TActorContext;
  }) => {
    const { appConnectionId, caPoolName } = configuration;

    const connection = await validateConnectionForProject(appConnectionId, projectId, actor);
    const tier = await checkCaPool(connection, caPoolName);

    const caEntity = await certificateAuthorityDAL.transaction(async (tx) => {
      try {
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
            type: CaType.GCP_CAS,
            configuration: { caPoolName, tier }
          },
          tx
        );

        return await certificateAuthorityDAL.findByIdWithAssociatedCa(ca.id, tx);
      } catch (error) {
        // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-explicit-any
        if ((error as any)?.error?.code === "23505") {
          throw duplicateCaNameError(name);
        }
        throw error;
      }
    });

    if (!caEntity.externalCa?.id) {
      throw externalCaNotSavedError(name);
    }

    return castDbEntryToGcpCasCertificateAuthority(caEntity);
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
    configuration: TUpdateGcpCasCertificateAuthorityDTO["configuration"];
    actor: TActorContext;
    name?: string;
  }) => {
    let tier: GcpCasPoolTier | undefined;

    // Checked before the transaction, since it reads the connection through KMS and calls Google.
    if (configuration) {
      const { appConnectionId, caPoolName } = configuration;

      const existingCa = await certificateAuthorityDAL.findByIdWithAssociatedCa(id);
      if (existingCa.externalCa?.type !== CaType.GCP_CAS) {
        throw caTypeMismatchError(id, CaType.GCP_CAS);
      }
      const existing = castDbEntryToGcpCasCertificateAuthority(existingCa);

      const connection = await validateConnectionForProject(appConnectionId, existing.projectId, actor);

      const isPoolUnchanged =
        existing.configuration.caPoolName === caPoolName && existing.configuration.appConnectionId === appConnectionId;
      tier = isPoolUnchanged ? existing.configuration.tier : await checkCaPool(connection, caPoolName);

      // Revocation is allowed or refused by the CA's tier for every certificate it issued, so the tier can't change.
      if (tier !== existing.configuration.tier) {
        throw new BadRequestError({
          message: `CA pool '${caPoolName}' is ${GCP_CAS_TIER_WITH_ARTICLE[tier]} tier pool, but this certificate authority was created on ${GCP_CAS_TIER_WITH_ARTICLE[existing.configuration.tier]} tier pool. Whether a certificate can be revoked depends on the tier, so a certificate authority can't move to a pool of another tier. Create a new certificate authority for this pool.`
        });
      }
    }

    const updatedCa = await certificateAuthorityDAL.transaction(async (tx) => {
      if (configuration && tier) {
        await externalCertificateAuthorityDAL.update(
          {
            caId: id,
            type: CaType.GCP_CAS
          },
          {
            appConnectionId: configuration.appConnectionId,
            configuration: { caPoolName: configuration.caPoolName, tier }
          },
          tx
        );
      }

      if (name || status || hasDeleteProtection !== undefined) {
        await certificateAuthorityDAL.updateById(
          id,
          {
            name,
            status,
            hasDeleteProtection
          },
          tx
        );
      }

      return certificateAuthorityDAL.findByIdWithAssociatedCa(id, tx);
    });

    if (!updatedCa.externalCa?.id) {
      throw new BadRequestError({ message: "Failed to update external certificate authority" });
    }

    return castDbEntryToGcpCasCertificateAuthority(updatedCa);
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
        [`${TableName.ExternalCertificateAuthority}.type` as "type"]: CaType.GCP_CAS
      },
      {},
      permissionFilters
    );

    return cas.map(castDbEntryToGcpCasCertificateAuthority);
  };

  const assertNotRevokedOnReadBack = (issued: TGcpCasCertificate, certificateName: string): TGcpCasCertificate => {
    if (issued.revocationDetails) {
      throw new BadRequestError({
        message: `Google Cloud CA Service issued '${certificateName}', but it was revoked before Infisical saved it. Request the certificate again.`
      });
    }
    return issued;
  };

  const readIssuedCertificate = async (accessToken: string, certificateName: string) => {
    let issued: TGcpCasCertificate;
    try {
      issued = await getGcpCasResource<TGcpCasCertificate>(accessToken, certificateName);
    } catch (error) {
      throw toGcpCasReadBackError(error, certificateName);
    }
    return assertNotRevokedOnReadBack(issued, certificateName);
  };

  const tryReadExistingEnterpriseCertificate = async (accessToken: string, certificateName: string) => {
    let issued: TGcpCasCertificate;
    try {
      issued = await getGcpCasResource<TGcpCasCertificate>(accessToken, certificateName);
    } catch (error) {
      if (isAxiosError(error) && error.response?.status === 404) {
        return undefined;
      }
      throw toGcpCasReadBackError(error, certificateName, "probe");
    }
    return assertNotRevokedOnReadBack(issued, certificateName);
  };

  const isTransientGcpTokenError = (error: unknown): boolean => {
    if (error instanceof GatewayTimeoutError) return true;
    if (isAxiosError(error)) {
      const kind = classifyGcpCasFailure(error);
      return kind === "neverSent" || kind === "throttled" || kind === "unanswered";
    }
    if (error instanceof BadRequestError) {
      return /could not complete the request|Unable to validate connection|ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENOTFOUND|socket hang up|\b(429|500|502|503|504|UNAVAILABLE|RESOURCE_EXHAUSTED|INTERNAL|DEADLINE_EXCEEDED)\b/i.test(
        error.message
      );
    }
    return false;
  };

  // A retry of the same issuance sends the same certificateId and requestId. Google answers a certificateId it
  // already issued with ALREADY_EXISTS, so that certificate is read back instead of issuing a second one. A DevOps
  // tier pool ignores certificateId and stores nothing to read back.
  const createCertificateInPool = async ({
    accessToken,
    caPoolName,
    tier,
    certificateId,
    requestId,
    body,
    resumesSentCreate,
    onSubmitted
  }: {
    accessToken: string;
    caPoolName: string;
    tier: GcpCasPoolTier;
    certificateId: string;
    requestId: string;
    body: ReturnType<typeof buildGcpCasCertificateRequestBody>;
    resumesSentCreate: boolean;
    onSubmitted?: (submission: TGcpCasCertificateOrderResume) => Promise<void>;
  }) => {
    const certificateName = `${caPoolName}/certificates/${certificateId}`;
    const saveCertificateName = async () => {
      if (tier === GcpCasPoolTier.ENTERPRISE && onSubmitted) {
        await onSubmitted({ sentToPool: caPoolName, certificateName });
      }
    };

    let earlierSendMayHaveIssued = resumesSentCreate;
    let issued: TGcpCasCertificate;
    try {
      ({ data: issued } = await request.post<TGcpCasCertificate>(gcpCasUrl(`${caPoolName}/certificates`), body, {
        ...gcpCasRequestConfig(accessToken),
        params: { certificateId, requestId },
        "axios-retry": {
          retryCondition: gcpCasCreateRetryCondition(tier),
          onRetry: (_retryCount, resentAfter) => {
            if (mayHaveIssued(resentAfter)) earlierSendMayHaveIssued = true;
          }
        }
      }));
    } catch (error) {
      const outcome = gcpCasCreateOutcome(error, tier);
      // Nothing sent for this request can have issued, so the next run may send the create as a first send.
      if (outcome === "retry" && !earlierSendMayHaveIssued && !mayHaveIssued(error) && onSubmitted) {
        await onSubmitted({});
      }
      if (outcome !== "readBack") {
        throw toGcpCasCreateError(error, outcome, { caPoolName, certificateName, earlierSendMayHaveIssued });
      }

      await saveCertificateName();
      logger.info(
        `Google Cloud CA Service already issued this certificate, reading it back [certificateName=${certificateName}]`
      );
      return readIssuedCertificate(accessToken, certificateName);
    }

    await saveCertificateName();
    return issued;
  };

  const orderCertificate = async ({
    caId,
    profileId,
    idempotencyKey,
    commonName,
    altNames = [],
    keyUsages = [],
    extendedKeyUsages = [],
    validity,
    signatureAlgorithm,
    keyAlgorithm = CertKeyAlgorithm.RSA_2048,
    isRenewal,
    originalCertificateId,
    csr,
    organization,
    organizationalUnit,
    country,
    state,
    locality,
    basicConstraints,
    isCancelled,
    resume,
    onSubmitted
  }: {
    caId: string;
    profileId?: string;
    // Stable across retries of one issuance, so Google returns the same certificate instead of issuing twice.
    idempotencyKey: string;
    commonName: string;
    altNames?: Array<{ type: CertSubjectAlternativeNameType; value: string }>;
    keyUsages?: CertKeyUsage[];
    extendedKeyUsages?: CertExtendedKeyUsage[];
    validity: { ttl: string };
    signatureAlgorithm?: string;
    keyAlgorithm?: CertKeyAlgorithm;
    isRenewal?: boolean;
    originalCertificateId?: string;
    csr?: string;
    organization?: string;
    organizationalUnit?: string;
    country?: string;
    state?: string;
    locality?: string;
    basicConstraints?: { isCA: boolean; pathLength?: number | null } | null;
    isCancelled?: () => Promise<boolean>;
    resume?: TGcpCasCertificateOrderResume;
    onSubmitted?: (submission: TGcpCasCertificateOrderResume) => Promise<void>;
  }) => {
    const ca = await certificateAuthorityDAL.findByIdWithAssociatedCa(caId);
    if (!ca.externalCa || ca.externalCa.type !== CaType.GCP_CAS) {
      throw new BadRequestError({ message: "CA is not a Google Cloud CA Service certificate authority" });
    }

    const gcpCasCa = castDbEntryToGcpCasCertificateAuthority(ca);
    if (gcpCasCa.status !== CaStatus.ACTIVE) {
      throw new BadRequestError({ message: "CA is disabled" });
    }

    const { appConnectionId, caPoolName, tier } = gcpCasCa.configuration;
    const gcpCertificateId = buildGcpCasCertificateId(idempotencyKey);

    if (resume?.sentToPool && resume.sentToPool !== caPoolName) {
      throw gcpCasOrderInOtherPoolError(resume, { caPoolName, tier, certificateId: gcpCertificateId });
    }

    // A DevOps pool would issue a second certificate if asked again.
    if (resume?.sentToPool && tier === GcpCasPoolTier.DEVOPS) {
      throw new CaOrderOutcomeUnknownError(
        `An earlier attempt sent the certificate request to Google Cloud CA Service for CA pool '${caPoolName}' and didn't finish. It may have issued the certificate, but a DevOps tier pool keeps no copy Infisical can read back, so Infisical didn't ask again in case that issued a second one. Request the certificate again if you still need it.`
      );
    }

    let publicKeySpkiDer: Buffer;
    let csrObj: x509.Pkcs10CertificateRequest | undefined;
    let skLeaf = csr ? undefined : resume?.privateKey;
    const isNewKey = !csr && !skLeaf;

    // Google never sees the CSR in config-based issuance, so Infisical checks the requester holds its key.
    if (csr) {
      csrObj = parseCsr(csr);
      const isSignatureValid = await csrObj.verify().catch(() => false);
      if (!isSignatureValid) {
        throw new BadRequestError({
          message: "The CSR's signature does not match its public key. Generate the CSR again with its private key."
        });
      }
      publicKeySpkiDer = toSpkiDer(csrObj.publicKey);
    } else {
      if (!skLeaf) {
        const leafKeys = await crypto.nativeCrypto.subtle.generateKey(keyAlgorithmToAlgCfg(keyAlgorithm), true, [
          "sign",
          "verify"
        ]);
        skLeaf = crypto.nativeCrypto.KeyObject.from(leafKeys.privateKey).export({
          format: "pem",
          type: "pkcs8"
        }) as string;
      }
      publicKeySpkiDer = crypto.nativeCrypto.createPublicKey(skLeaf).export({ format: "der", type: "spki" });
    }

    let resolvedBasicConstraints = basicConstraints;
    if (resolvedBasicConstraints === undefined && csrObj) {
      const bcExt = csrObj.getExtension("2.5.29.19");
      if (bcExt instanceof x509.BasicConstraintsExtension) {
        resolvedBasicConstraints = {
          isCA: bcExt.ca,
          ...(bcExt.pathLength !== undefined && { pathLength: bcExt.pathLength })
        };
      }
    }

    const body = buildGcpCasCertificateRequestBody({
      ttl: validity.ttl,
      subject: buildGcpCasSubject({
        csr: csrObj,
        commonName,
        organization,
        organizationalUnit,
        country,
        state,
        locality
      }),
      altNames,
      keyUsages,
      extendedKeyUsages,
      basicConstraints: resolvedBasicConstraints,
      publicKeyPem: spkiDerToPem(publicKeySpkiDer)
    });

    const certificateManagerKmsId = await kmsDataKeyService.getProjectCertificateKmsKeyId(ca.projectId);
    const kmsEncryptor = await kmsKeyService.encryptWithKmsKey({ kmsId: certificateManagerKmsId });

    const expectedCertificateName = `${caPoolName}/certificates/${gcpCertificateId}`;
    const accessToken = await getAccessTokenForConnection(appConnectionId).catch((error: unknown) => {
      if (!isTransientGcpTokenError(error)) throw error;
      const reason = error instanceof Error ? error.message : "Unknown error";
      if (resume?.certificateName) {
        throw new ExternalCaPendingError({
          message: `Waiting to obtain a GCP access token to read certificate '${resume.certificateName}' back from Google Cloud CA Service (${reason})`,
          timeoutMessage: `Google Cloud CA Service issued certificate '${resume.certificateName}', but Infisical couldn't obtain a GCP access token to read it back within ${GCP_CAS_READ_BACK_WAIT_LIMIT_MS / 60_000} minutes (${reason}). Revoke it in Google Cloud CA Service if you won't use it, then request the certificate again.`,
          waitLimitMs: GCP_CAS_READ_BACK_WAIT_LIMIT_MS
        });
      }
      const earlierSendNote =
        resume?.sentToPool && tier === GcpCasPoolTier.ENTERPRISE
          ? ` An earlier attempt may have issued certificate '${expectedCertificateName}'. Revoke it in Google Cloud CA Service if you won't use it.`
          : "";
      throw new RetryableCaError(
        `Infisical couldn't obtain a GCP access token to issue a certificate from CA pool '${caPoolName}' (${reason}).${earlierSendNote}`
      );
    });

    let issued: TGcpCasCertificate;
    if (resume?.certificateName) {
      issued = await readIssuedCertificate(accessToken, resume.certificateName);
    } else if (resume?.sentToPool && tier === GcpCasPoolTier.ENTERPRISE) {
      const existing = await tryReadExistingEnterpriseCertificate(accessToken, expectedCertificateName);
      if (existing) {
        if (onSubmitted) await onSubmitted({ sentToPool: caPoolName, certificateName: expectedCertificateName });
        issued = existing;
      } else {
        if (onSubmitted) {
          await onSubmitted({
            sentToPool: caPoolName,
            ...(isNewKey && { privateKey: skLeaf }),
            recheckOriginal: true
          });
        }
        issued = await createCertificateInPool({
          accessToken,
          caPoolName,
          tier,
          certificateId: gcpCertificateId,
          requestId: buildGcpCasIssueRequestId(idempotencyKey),
          body,
          resumesSentCreate: false,
          onSubmitted
        });
      }
    } else {
      // The save refuses a request that is no longer pending, and on a first send one whose create another run claimed
      // meanwhile, so it is also the last check before Google issues.
      if (onSubmitted) await onSubmitted({ sentToPool: caPoolName, ...(isNewKey && { privateKey: skLeaf }) });
      issued = await createCertificateInPool({
        accessToken,
        caPoolName,
        tier,
        certificateId: gcpCertificateId,
        requestId: buildGcpCasIssueRequestId(idempotencyKey),
        body,
        resumesSentCreate: Boolean(resume?.sentToPool),
        onSubmitted
      });
    }

    const certificateName = tier === GcpCasPoolTier.ENTERPRISE ? issued.name : undefined;
    if (!issued.pemCertificate || (tier === GcpCasPoolTier.ENTERPRISE && !certificateName)) {
      throw new BadRequestError({
        message: `Google Cloud CA Service returned no certificate for CA pool '${caPoolName}'. Request the certificate again.`
      });
    }

    let certObj: x509.X509Certificate;
    try {
      certObj = new x509.X509Certificate(issued.pemCertificate);
    } catch (error) {
      throw new BadRequestError({
        message: `Failed to parse certificate from Google Cloud CA Service: ${error instanceof Error ? error.message : "Unknown error"}`
      });
    }

    // An earlier attempt's certificate carries the key saved with the claim through onSubmitted. It differs only for a
    // job with no certificate request, which has nowhere to save the key or the claim.
    if (!toSpkiDer(certObj.publicKey).equals(publicKeySpkiDer)) {
      throw new BadRequestError({
        message: `Google Cloud CA Service already issued ${issued.name ? `certificate '${issued.name}'` : "a certificate"} for this request with a different key pair, so Infisical can't use it. Request the certificate again.`
      });
    }

    const certificatePem = issued.pemCertificate;
    const certificateChainPem = (issued.pemCertificateChain ?? []).map((pem) => pem.trim()).join("\n");

    const { cipherTextBlob: encryptedCertificate } = await kmsEncryptor({
      plainText: Buffer.from(new Uint8Array(certObj.rawData))
    });

    const { cipherTextBlob: encryptedCertificateChain } = await kmsEncryptor({
      plainText: Buffer.from(certificateChainPem)
    });

    const encryptedPrivateKey = skLeaf
      ? (await kmsEncryptor({ plainText: Buffer.from(skLeaf) })).cipherTextBlob
      : undefined;

    if (isCancelled && (await isCancelled())) {
      throw new CertificateRequestCancelledError();
    }

    const parsedFields = extractExternallyIssuedCertificateFields(certObj);

    const certificateId = await certificateDAL.transaction(async (tx) => {
      const cert = await certificateDAL.create(
        {
          ...parsedFields,
          caId: ca.id,
          profileId,
          status: CertStatus.ACTIVE,
          projectId: ca.projectId,
          friendlyName: parsedFields.commonName ?? commonName,
          commonName: parsedFields.commonName ?? commonName,
          altNames: parsedFields.altNames ?? altNames.map((san) => san.value).join(","),
          keyUsages: parsedFields.keyUsages ?? keyUsages,
          extendedKeyUsages: parsedFields.extendedKeyUsages ?? extendedKeyUsages,
          keyAlgorithm: parsedFields.keyAlgorithm ?? keyAlgorithm,
          signatureAlgorithm: parsedFields.signatureAlgorithm ?? signatureAlgorithm,
          renewedFromCertificateId: isRenewal && originalCertificateId ? originalCertificateId : null,
          ...(certificateName && { externalMetadata: { type: CaType.GCP_CAS, certificateName } })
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

      return cert.id;
    });

    return {
      certificate: certificatePem,
      certificateChain: certificateChainPem,
      privateKey: skLeaf || "",
      serialNumber: certObj.serialNumber,
      certificateId,
      ca: gcpCasCa
    };
  };

  const revokeCertificate = async ({
    caId,
    serialNumber,
    reason
  }: {
    caId: string;
    serialNumber: string;
    reason: CrlReason;
  }) => {
    const ca = await certificateAuthorityDAL.findByIdWithAssociatedCa(caId);
    if (!ca.externalCa || ca.externalCa.type !== CaType.GCP_CAS) {
      throw new BadRequestError({ message: "CA is not a Google Cloud CA Service certificate authority" });
    }

    const gcpCasCa = castDbEntryToGcpCasCertificateAuthority(ca);

    const cert = await certificateDAL.findOneLiveFirst({ caId, serialNumber });
    if (!cert) {
      throw new NotFoundError({
        message: `Certificate not found for revocation [caId=${caId}] [serialNumber=${serialNumber}]`
      });
    }

    const metadata = GcpCasExternalMetadataSchema.safeParse(cert.externalMetadata);
    if (!metadata.success || !isValidGcpCasCertificateName(metadata.data.certificateName)) {
      throw new BadRequestError({
        message: `Certificate '${cert.id}' has no Google Cloud CA Service certificate name, so Infisical can't revoke it in Google Cloud CA Service.`
      });
    }
    const { certificateName } = metadata.data;

    const accessToken = await getAccessTokenForConnection(gcpCasCa.configuration.appConnectionId);

    try {
      await request.post(
        gcpCasUrl(`${certificateName}:revoke`),
        { reason: CRL_REASON_TO_GCP_CAS_REVOCATION_REASON[reason], requestId: uuidv4() },
        gcpCasRequestConfig(accessToken)
      );
      return { alreadyRevoked: false };
    } catch (error) {
      const status = isAxiosError(error) ? error.response?.status : undefined;
      if (status !== 400 && status !== 409) throw toGcpCasError(error, "revoke", certificateName);

      // Google's refusal doesn't say whether the certificate was already revoked, so read it back.
      const current = await getGcpCasResource<TGcpCasCertificate>(accessToken, certificateName).catch(
        (readError: unknown) => {
          logger.warn(
            { httpStatus: isAxiosError(readError) ? readError.response?.status : undefined },
            `Failed to read the Google Cloud CA Service certificate after a refused revoke [caId=${caId}] [certificateName=${certificateName}]`
          );
          return null;
        }
      );
      if (current?.revocationDetails) {
        logger.info(
          `Google Cloud CA Service certificate already revoked upstream, treating as success [caId=${caId}] [serialNumber=${serialNumber}]`
        );
        return { alreadyRevoked: true };
      }
      throw toGcpCasError(error, "revoke", certificateName);
    }
  };

  return {
    createCertificateAuthority,
    updateCertificateAuthority,
    listCertificateAuthorities,
    orderCertificate,
    revokeCertificate
  };
};
