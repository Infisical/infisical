import {
  ACMPCAClient,
  type ApiPassthrough,
  type ASN1Subject,
  CertificateAuthorityStatus,
  DescribeCertificateAuthorityCommand,
  GetCertificateCommand,
  IssueCertificateCommand,
  type IssueCertificateCommandInput,
  RequestAlreadyProcessedException,
  RequestInProgressException,
  RevokeCertificateCommand,
  ValidityPeriodType
} from "@aws-sdk/client-acm-pca";
import * as x509 from "@peculiar/x509";
import RE2 from "re2";

import { ProjectType, TableName } from "@app/db/schemas";
import type { TActorContext } from "@app/domains/lib/actor-context";
import { TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";
import { TKmsDataKeyService, TKmsKeyService } from "@app/domains/platform/kms-core/ce/module";
import { CustomAWSHasher } from "@app/lib/aws/hashing";
import { keyAlgorithmToAlgCfg } from "@app/lib/certificates/x509-fns";
import { crypto } from "@app/lib/crypto/cryptography";
import { delay } from "@app/lib/delay";
import { BadRequestError } from "@app/lib/errors";
import { ProcessedPermissionRules } from "@app/lib/knex/permission-filter-utils";
import { logger } from "@app/lib/logger";
import { TAppConnectionDALFactory } from "@app/services/app-connection/app-connection-dal";
import { AppConnection, AWSRegion } from "@app/services/app-connection/app-connection-enums";
import { decryptAppConnection } from "@app/services/app-connection/app-connection-fns";
import { TAppConnectionServiceFactory } from "@app/services/app-connection/app-connection-service";
import { getAwsConnectionConfig } from "@app/services/app-connection/aws/aws-connection-fns";
import { TAwsConnection } from "@app/services/app-connection/aws/aws-connection-types";
import { isRequestKeyOfCertificate } from "@app/services/certificate-common/certificate-csr-utils";
import {
  appendCustomExtensions,
  assertAwsPcaCustomExtensionLimit,
  TResolvedCustomExtension
} from "@app/services/certificate-common/certificate-extension-fns";
import { buildIdempotencyToken } from "@app/services/certificate-common/certificate-issuance-utils";
import {
  CaOrderOutcomeUnknownError,
  CertificateRequestCancelledError,
  ExternalCaPendingError
} from "@app/services/certificate-common/certificate-request-errors";
import { TCertificateProfileDALFactory } from "@app/services/certificate-profile/certificate-profile-dal";
import { TCertificateBodyDALFactory } from "@app/services/certificate/certificate-body-dal";
import { TCertificateDALFactory } from "@app/services/certificate/certificate-dal";
import {
  extractExternallyIssuedCertificateFields,
  linkRenewedCertificate
} from "@app/services/certificate/certificate-fns";
import { TCertificateSecretDALFactory } from "@app/services/certificate/certificate-secret-dal";
import {
  CertExtendedKeyUsage,
  CertExtendedKeyUsageNameToOID,
  CertKeyAlgorithm,
  CertKeyUsage,
  CertStatus,
  CertSubjectAlternativeNameType,
  CrlReason,
  getSanOtherNameOid,
  mapSanTypeToX509Type
} from "@app/services/certificate/certificate-types";

import { TCertificateAuthorityDALFactory } from "../certificate-authority-dal";
import { CaStatus, CaType } from "../certificate-authority-enums";
import {
  awsInstanceCredentialsMissingError,
  awsTransientCaError,
  awsTransientError,
  caAppConnectionNotFoundError,
  caNotFoundError,
  duplicateCaNameError,
  externalCaNotSavedError,
  isAwsInstanceCredentialsMissing,
  isAwsThrottlingError,
  isAwsTransientError
} from "../certificate-authority-errors";
import { createDistinguishedName, extractDnParts, importKeyPairFromPrivateKeyPem } from "../certificate-authority-fns";
import { TExternalCertificateAuthorityDALFactory } from "../external-certificate-authority-dal";
import {
  CA_KEY_ALGORITHM_TO_SIGNING_ALGORITHM_MAP,
  CRL_REASON_TO_REVOCATION_REASON_MAP
} from "./aws-pca-certificate-authority-enums";
import {
  TAwsPcaCertificateAuthority,
  TAwsPcaCertificateOrderResume,
  TCreateAwsPcaCertificateAuthorityDTO,
  TUpdateAwsPcaCertificateAuthorityDTO
} from "./aws-pca-certificate-authority-types";
import { resolveAwsPcaTemplateArn } from "./aws-pca-certificate-authority-validators";

const AWS_PCA_ISSUANCE_WAIT_LIMIT_MS = 17 * 60_000;
const AWS_PCA_CERTIFICATE_ARN_SEPARATOR = "/certificate/";

const base64UrlToBase64 = (base64url: string): string => {
  let base64 = base64url.replace(new RE2(/-/g), "+").replace(new RE2(/_/g), "/");

  const padding = base64.length % 4;
  if (padding === 2) {
    base64 += "==";
  } else if (padding === 3) {
    base64 += "=";
  }

  return base64;
};

const ensureCsrPemFormat = (csr: string): string => {
  const trimmedCsr = csr.trim();

  if (
    trimmedCsr.includes("-----BEGIN CERTIFICATE REQUEST-----") ||
    trimmedCsr.includes("-----BEGIN NEW CERTIFICATE REQUEST-----")
  ) {
    return trimmedCsr;
  }

  const standardBase64 = base64UrlToBase64(trimmedCsr);

  const base64Lines = standardBase64.match(new RE2(".{1,64}", "g")) || [standardBase64];
  return `-----BEGIN CERTIFICATE REQUEST-----\n${base64Lines.join("\n")}\n-----END CERTIFICATE REQUEST-----`;
};

const parseTtlToDays = (ttl: string): number => {
  const match = ttl.match(new RE2("^(\\d+)([dhm])$"));
  if (!match) {
    throw new BadRequestError({ message: `Invalid TTL format: ${ttl}` });
  }

  const [, value, unit] = match;
  const num = parseInt(value, 10);

  switch (unit) {
    case "d":
      return num;
    case "h":
      return Math.ceil(num / 24);
    case "m":
      return Math.ceil(num / (24 * 60));
    default:
      throw new BadRequestError({ message: `Invalid TTL unit: ${unit}` });
  }
};

const calculateFinalRenewBeforeDays = (
  profile: { apiConfig?: { autoRenew?: boolean; renewBeforeDays?: number } } | undefined,
  ttl: string
): number | undefined => {
  const hasAutoRenewEnabled = profile?.apiConfig?.autoRenew === true;
  if (!hasAutoRenewEnabled) {
    return undefined;
  }

  const profileRenewBeforeDays = profile?.apiConfig?.renewBeforeDays;
  if (profileRenewBeforeDays !== undefined) {
    const certificateTtlInDays = parseTtlToDays(ttl);
    if (profileRenewBeforeDays >= certificateTtlInDays) {
      return Math.max(1, certificateTtlInDays - 1);
    }
    return profileRenewBeforeDays;
  }

  return undefined;
};

export const buildAwsPcaApiPassthroughSubject = ({
  csr,
  csrPem,
  commonName,
  organization,
  organizationalUnit,
  country,
  state,
  locality
}: {
  csr?: string;
  csrPem: string;
  commonName?: string;
  organization?: string;
  organizationalUnit?: string;
  country?: string;
  state?: string;
  locality?: string;
}): ASN1Subject => {
  const enforcedSubject = csr
    ? extractDnParts(new x509.Pkcs10CertificateRequest(csrPem).subjectName)
    : { commonName, organization, ou: organizationalUnit, country, province: state, locality };

  const subject: ASN1Subject = {};
  if (enforcedSubject.commonName) subject.CommonName = enforcedSubject.commonName;
  if (enforcedSubject.organization) subject.Organization = enforcedSubject.organization;
  if (enforcedSubject.ou) subject.OrganizationalUnit = enforcedSubject.ou;
  if (enforcedSubject.country) subject.Country = enforcedSubject.country;
  if (enforcedSubject.province) subject.State = enforcedSubject.province;
  if (enforcedSubject.locality) subject.Locality = enforcedSubject.locality;
  return subject;
};

type TAwsPcaCertificateAuthorityFnsDeps = {
  appConnectionDAL: Pick<TAppConnectionDALFactory, "findById" | "updateById">;
  appConnectionService: Pick<TAppConnectionServiceFactory, "validateAppConnectionUsageById">;
  certificateAuthorityDAL: Pick<
    TCertificateAuthorityDALFactory,
    "create" | "transaction" | "findByIdWithAssociatedCa" | "updateById" | "findWithAssociatedCa" | "findById"
  >;
  externalCertificateAuthorityDAL: Pick<TExternalCertificateAuthorityDALFactory, "create" | "update">;
  certificateDAL: Pick<TCertificateDALFactory, "create" | "findById" | "transaction" | "updateById">;
  certificateBodyDAL: Pick<TCertificateBodyDALFactory, "create">;
  certificateSecretDAL: Pick<TCertificateSecretDALFactory, "create">;
  kmsDataKeyService: TKmsDataKeyService;
  kmsKeyService: TKmsKeyService;
  certificateProfileDAL?: Pick<TCertificateProfileDALFactory, "findById">;
  instanceConfigService: TInstanceConfigService;
};

const buildPcaClient = async (
  connection: TAwsConnection,
  region: AWSRegion,
  instanceConfigService: TInstanceConfigService,
  maxAttempts?: number
) => {
  const awsConfig = await getAwsConnectionConfig(
    { ...connection, projectType: ProjectType.CertificateManager },
    instanceConfigService,
    region
  );

  return new ACMPCAClient({
    sha256: CustomAWSHasher,
    useFipsEndpoint: crypto.isFipsModeEnabled(),
    credentials: awsConfig.credentials,
    region: awsConfig.region,
    ...(maxAttempts && { maxAttempts })
  });
};

const createPcaClient = async ({
  appConnectionId,
  region,
  appConnectionDAL,
  kmsDataKeyService,
  instanceConfigService,
  maxAttempts
}: {
  appConnectionId: string;
  region: AWSRegion;
  appConnectionDAL: Pick<TAppConnectionDALFactory, "findById">;
  kmsDataKeyService: TKmsDataKeyService;
  instanceConfigService: TInstanceConfigService;
  maxAttempts?: number;
}) => {
  const appConnection = await appConnectionDAL.findById(appConnectionId);
  if (!appConnection) {
    throw caAppConnectionNotFoundError(appConnectionId, AppConnection.AWS);
  }

  const decryptedConnection = (await decryptAppConnection(appConnection, kmsDataKeyService)) as TAwsConnection;
  return buildPcaClient(decryptedConnection, region, instanceConfigService, maxAttempts);
};

const awsPcaIssuancePendingError = (certificateArn: string) =>
  new ExternalCaPendingError({
    message: `Waiting for AWS Private CA to issue the certificate (ARN: ${certificateArn})`,
    timeoutMessage: `Certificate was not ready within ${AWS_PCA_ISSUANCE_WAIT_LIMIT_MS / 60_000} minutes. The certificate ARN is ${certificateArn}. It may still be processing.`,
    waitLimitMs: AWS_PCA_ISSUANCE_WAIT_LIMIT_MS
  });

const getIssuedCertificate = async (
  pcaClient: ACMPCAClient,
  certificateArn: string
): Promise<{ certificate: string; certificateChain: string }> => {
  try {
    const result = await pcaClient.send(
      new GetCertificateCommand({
        CertificateAuthorityArn: certificateArn.slice(0, certificateArn.lastIndexOf(AWS_PCA_CERTIFICATE_ARN_SEPARATOR)),
        CertificateArn: certificateArn
      })
    );

    if (result.Certificate) {
      return {
        certificate: result.Certificate,
        certificateChain: result.CertificateChain || ""
      };
    }
  } catch (error) {
    if (!(error instanceof RequestInProgressException) && !isAwsTransientError(error)) throw error;
  }

  throw awsPcaIssuancePendingError(certificateArn);
};

const AWS_PCA_ISSUE_ATTEMPTS = 3;
const AWS_PCA_ISSUE_RETRY_DELAY_MS = 1_000;

const issueCertificateInPlace = async ({
  pcaClient,
  input,
  unconfirmedError
}: {
  pcaClient: ACMPCAClient;
  input: IssueCertificateCommandInput;
  unconfirmedError: (reason: string, error: unknown) => Error;
}) => {
  let isEveryAttemptThrottled = true;
  for (let attempt = 1; ; attempt += 1) {
    try {
      // eslint-disable-next-line no-await-in-loop
      return await pcaClient.send(new IssueCertificateCommand(input));
    } catch (error) {
      const isTransient = isAwsTransientError(error);
      if (!isTransient && isEveryAttemptThrottled) throw error;
      const { code } = error as { code?: string };
      const reason = code ?? (error as Error).name;
      if (!isTransient) throw unconfirmedError(reason, error);
      isEveryAttemptThrottled = isEveryAttemptThrottled && isAwsThrottlingError(error as Error);
      if (attempt >= AWS_PCA_ISSUE_ATTEMPTS) {
        if (isEveryAttemptThrottled) throw awsTransientCaError("AWS Private CA", error as Error);
        throw unconfirmedError(reason, error);
      }
      // eslint-disable-next-line no-await-in-loop
      await delay(AWS_PCA_ISSUE_RETRY_DELAY_MS * attempt);
    }
  }
};

/**
 * Queries the CA's key algorithm via DescribeCertificateAuthority and returns
 * a compatible signing algorithm, plus the usage mode. The SigningAlgorithm in
 * IssueCertificateCommand must match the CA's key type, not the leaf certificate's key type.
 */
const describeCaForIssuance = async (pcaClient: ACMPCAClient, certificateAuthorityArn: string) => {
  const describeResult = await pcaClient
    .send(
      new DescribeCertificateAuthorityCommand({
        CertificateAuthorityArn: certificateAuthorityArn
      })
    )
    .catch((error: unknown) => {
      if (isAwsTransientError(error)) throw awsTransientCaError("AWS Private CA", error as Error);
      throw error;
    });

  const caKeyAlgorithm = describeResult.CertificateAuthority?.CertificateAuthorityConfiguration?.KeyAlgorithm;

  if (!caKeyAlgorithm) {
    throw new BadRequestError({
      message: "Could not determine the CA's key algorithm from AWS PCA"
    });
  }

  const signingAlgorithm = CA_KEY_ALGORITHM_TO_SIGNING_ALGORITHM_MAP[caKeyAlgorithm];
  if (!signingAlgorithm) {
    throw new BadRequestError({
      message: `Unsupported CA key algorithm: ${caKeyAlgorithm}`
    });
  }

  return { signingAlgorithm, usageMode: describeResult.CertificateAuthority?.UsageMode };
};

// Setup checks the CA before saving it, so an error AWS returns (from STS AssumeRole or DescribeCertificateAuthority)
// is the caller's configuration to fix and becomes a 400, as does a missing instance credential, except throttling and
// AWS-side faults, which become a 500 so the caller retries. Other errors without AWS's response metadata come from
// Infisical itself and are rethrown.
const assertPrivateCaActiveForSetup = async ({
  connection,
  certificateAuthorityArn,
  region,
  instanceConfigService
}: {
  connection: TAwsConnection;
  certificateAuthorityArn: string;
  region: AWSRegion;
  instanceConfigService: TInstanceConfigService;
}) => {
  let describeResult;
  let pcaClient: Awaited<ReturnType<typeof buildPcaClient>> | undefined;
  try {
    pcaClient = await buildPcaClient(connection, region, instanceConfigService);
    describeResult = await pcaClient.send(
      new DescribeCertificateAuthorityCommand({
        CertificateAuthorityArn: certificateAuthorityArn
      })
    );
  } catch (error) {
    const logMessage = `AWS Private CA setup check failed [region=${region}] [certificateAuthorityArn=${certificateAuthorityArn}]`;
    if (isAwsInstanceCredentialsMissing(error)) {
      logger.warn(error, logMessage);
      throw awsInstanceCredentialsMissingError("AWS connection");
    }
    if (!(error instanceof Error) || !("$metadata" in error)) throw error;
    logger.warn(error, logMessage);
    if (isAwsTransientError(error)) throw awsTransientError(pcaClient ? "AWS Private CA" : "AWS STS", error);
    if (error.name === "ResourceNotFoundException") {
      throw new BadRequestError({
        message: `AWS Private CA has no certificate authority '${certificateAuthorityArn}' in region '${region}'. Check the ARN and the region.`
      });
    }
    if (
      [
        "AccessDenied",
        "AccessDeniedException",
        "UnrecognizedClientException",
        "InvalidClientTokenId",
        "ExpiredToken",
        "ExpiredTokenException",
        "NotAuthorized",
        "SignatureDoesNotMatch"
      ].includes(error.name)
    ) {
      throw new BadRequestError({
        message: `AWS refused the AWS connection's credentials while checking certificate authority '${certificateAuthorityArn}' (${error.name}). Check that the credentials are valid, that Infisical can assume the connection's role, and that it can call acm-pca:DescribeCertificateAuthority in region '${region}'.`
      });
    }
    throw new BadRequestError({
      message: `Could not check certificate authority '${certificateAuthorityArn}' with AWS Private CA in region '${region}' (${error.name}). Check the ARN, the region and the AWS connection, then try again.`
    });
  }

  if (describeResult.CertificateAuthority?.Status !== CertificateAuthorityStatus.ACTIVE) {
    throw new BadRequestError({
      message: `AWS Private CA '${certificateAuthorityArn}' is not ACTIVE (current status: ${describeResult.CertificateAuthority?.Status || "unknown"})`
    });
  }
};

export const castDbEntryToAwsPcaCertificateAuthority = (
  ca: Awaited<ReturnType<TCertificateAuthorityDALFactory["findByIdWithAssociatedCa"]>>
): TAwsPcaCertificateAuthority => {
  if (!ca.externalCa?.id) {
    throw new BadRequestError({ message: "Malformed AWS Private Certificate Authority" });
  }

  if (!ca.externalCa.appConnectionId) {
    throw new BadRequestError({
      message: "AWS app connection ID is missing from certificate authority configuration"
    });
  }

  const configuration = ca.externalCa.configuration as {
    certificateAuthorityArn: string;
    region: AWSRegion;
  };

  if (!configuration.certificateAuthorityArn || !configuration.region) {
    throw new BadRequestError({
      message: "AWS PCA configuration is incomplete — missing ARN or region"
    });
  }

  return {
    id: ca.id,
    type: CaType.AWS_PCA,
    enableDirectIssuance: ca.enableDirectIssuance,
    hasDeleteProtection: ca.hasDeleteProtection,
    name: ca.name,
    projectId: ca.projectId,
    configuration: {
      appConnectionId: ca.externalCa.appConnectionId,
      certificateAuthorityArn: configuration.certificateAuthorityArn,
      region: configuration.region
    },
    status: ca.status as CaStatus
  };
};

export const AwsPcaCertificateAuthorityFns = ({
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
  instanceConfigService
}: TAwsPcaCertificateAuthorityFnsDeps) => {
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
    configuration: TCreateAwsPcaCertificateAuthorityDTO["configuration"];
    actor: TActorContext;
  }) => {
    const { appConnectionId, certificateAuthorityArn, region } = configuration;

    const appConnection = await appConnectionDAL.findById(appConnectionId);
    if (!appConnection) {
      throw caAppConnectionNotFoundError(appConnectionId, AppConnection.AWS);
    }

    if (appConnection.app !== AppConnection.AWS) {
      throw new BadRequestError({
        message: `App connection with ID '${appConnectionId}' is not an AWS connection`
      });
    }

    const connection = (await appConnectionService.validateAppConnectionUsageById(
      appConnection.app as AppConnection,
      { connectionId: appConnectionId, projectId },
      actor
    )) as TAwsConnection;

    // Verify the CA exists and is ACTIVE in AWS
    await assertPrivateCaActiveForSetup({
      connection,
      certificateAuthorityArn,
      region,
      instanceConfigService
    });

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
            type: CaType.AWS_PCA,
            configuration: {
              certificateAuthorityArn,
              region
            }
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

    return castDbEntryToAwsPcaCertificateAuthority(caEntity);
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
    configuration: TUpdateAwsPcaCertificateAuthorityDTO["configuration"];
    actor: TActorContext;
    name?: string;
  }) => {
    // Validated before the transaction since the decrypt goes through KMS Core and the describe call hits AWS.
    if (configuration) {
      const { appConnectionId, certificateAuthorityArn, region } = configuration;

      const appConnection = await appConnectionDAL.findById(appConnectionId);
      if (!appConnection) {
        throw caAppConnectionNotFoundError(appConnectionId, AppConnection.AWS);
      }

      if (appConnection.app !== AppConnection.AWS) {
        throw new BadRequestError({
          message: `App connection with ID '${appConnectionId}' is not an AWS connection`
        });
      }

      const ca = await certificateAuthorityDAL.findById(id);
      if (!ca) {
        throw caNotFoundError(id);
      }

      const connection = (await appConnectionService.validateAppConnectionUsageById(
        appConnection.app as AppConnection,
        { connectionId: appConnectionId, projectId: ca.projectId },
        actor
      )) as TAwsConnection;

      // Verify the new CA exists and is ACTIVE in AWS
      await assertPrivateCaActiveForSetup({
        connection,
        certificateAuthorityArn,
        region,
        instanceConfigService
      });
    }

    const updatedCa = await certificateAuthorityDAL.transaction(async (tx) => {
      if (configuration) {
        const { appConnectionId, certificateAuthorityArn, region } = configuration;

        await externalCertificateAuthorityDAL.update(
          {
            caId: id,
            type: CaType.AWS_PCA
          },
          {
            appConnectionId,
            configuration: {
              certificateAuthorityArn,
              region
            }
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

    return castDbEntryToAwsPcaCertificateAuthority(updatedCa);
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
        [`${TableName.ExternalCertificateAuthority}.type` as "type"]: CaType.AWS_PCA
      },
      {},
      permissionFilters
    );

    return cas.map(castDbEntryToAwsPcaCertificateAuthority);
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
    notBefore,
    notAfter,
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
    customExtensions,
    isCancelled,
    resume,
    onSubmitted
  }: {
    caId: string;
    profileId?: string;
    // Must be stable across retries so AWS dedupes instead of issuing twice. Expires after 5 min.
    idempotencyKey: string;
    commonName: string;
    altNames?: Array<{ type: CertSubjectAlternativeNameType; value: string }>;
    keyUsages?: CertKeyUsage[];
    extendedKeyUsages?: CertExtendedKeyUsage[];
    validity: { ttl: string };
    notBefore?: Date;
    notAfter?: Date;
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
    customExtensions?: TResolvedCustomExtension[];
    isCancelled?: () => Promise<boolean>;
    resume?: TAwsPcaCertificateOrderResume;
    onSubmitted?: (submission: TAwsPcaCertificateOrderResume) => Promise<void>;
  }) => {
    const ca = await certificateAuthorityDAL.findByIdWithAssociatedCa(caId);
    if (!ca.externalCa || ca.externalCa.type !== CaType.AWS_PCA) {
      throw new BadRequestError({ message: "CA is not an AWS Private Certificate Authority" });
    }

    const awsPcaCa = castDbEntryToAwsPcaCertificateAuthority(ca);
    if (awsPcaCa.status !== CaStatus.ACTIVE) {
      throw new BadRequestError({ message: "CA is disabled" });
    }

    const { appConnectionId, certificateAuthorityArn, region } = awsPcaCa.configuration;

    if (
      resume?.certificateArn &&
      !resume.certificateArn.startsWith(`${certificateAuthorityArn}${AWS_PCA_CERTIFICATE_ARN_SEPARATOR}`)
    ) {
      throw new BadRequestError({
        message: `This certificate authority now points to a different AWS Private CA than the one the certificate ${resume.certificateArn} was requested from. Revoke it there if it was issued, then request the certificate again.`
      });
    }

    const certificateManagerKmsId = await kmsDataKeyService.getProjectCertificateKmsKeyId(ca.projectId);

    const kmsEncryptor = await kmsKeyService.encryptWithKmsKey({
      kmsId: certificateManagerKmsId
    });

    const pcaClient = await createPcaClient({
      appConnectionId,
      region,
      appConnectionDAL,
      kmsDataKeyService,
      instanceConfigService,
      maxAttempts: 1
    }).catch((error: unknown) => {
      if (!isAwsTransientError(error)) throw error;
      if (resume?.certificateArn) throw awsPcaIssuancePendingError(resume.certificateArn);
      throw awsTransientCaError("AWS STS", error as Error);
    });

    let certificateArn = resume?.certificateArn;
    let csrPem = csr ? ensureCsrPemFormat(csr) : "";
    let skLeaf = csr ? undefined : resume?.privateKey;

    if (!csr && !certificateArn) {
      const alg = keyAlgorithmToAlgCfg(keyAlgorithm);
      const leafKeys = skLeaf
        ? await importKeyPairFromPrivateKeyPem(skLeaf, alg)
        : await crypto.nativeCrypto.subtle.generateKey(alg, true, ["sign", "verify"]);
      const skLeafObj = crypto.nativeCrypto.KeyObject.from(leafKeys.privateKey);
      skLeaf = skLeafObj.export({ format: "pem", type: "pkcs8" }) as string;

      // Build CSR extensions
      const extensions: x509.Extension[] = [];
      if (altNames && altNames.length > 0) {
        // RFC 5280: SAN must be critical when the subject is empty
        const isSanCritical = !commonName;
        extensions.push(
          new x509.SubjectAlternativeNameExtension(
            altNames.map((san) => ({ type: mapSanTypeToX509Type(san.type), value: san.value })),
            isSanCritical
          )
        );
      }

      if (keyUsages && keyUsages.length > 0) {
        // eslint-disable-next-line no-bitwise
        const keyUsagesBitValue = keyUsages.reduce((accum, ku) => accum | x509.KeyUsageFlags[ku], 0);
        if (keyUsagesBitValue) {
          extensions.push(new x509.KeyUsagesExtension(keyUsagesBitValue, true));
        }
      }

      if (extendedKeyUsages && extendedKeyUsages.length > 0) {
        extensions.push(
          new x509.ExtendedKeyUsageExtension(
            extendedKeyUsages.map((eku) => CertExtendedKeyUsageNameToOID[eku]),
            true
          )
        );
      }

      appendCustomExtensions(extensions, customExtensions);

      // Build the DN via x509.Name (RFC 4514 escaping) rather than raw string concat so that
      // special characters in the attributes cannot inject additional RDNs.
      const subjectDn =
        createDistinguishedName({
          commonName,
          organization,
          ou: organizationalUnit,
          locality,
          province: state,
          country
        }) || `CN=${commonName}`;

      const csrObj = await x509.Pkcs10CertificateRequestGenerator.create({
        name: subjectDn,
        keys: leafKeys,
        signingAlgorithm: alg,
        ...(extensions.length > 0 && { extensions })
      });

      csrPem = csrObj.toString("pem");
    }

    let validityDays: number;
    if (notBefore && notAfter) {
      if (notAfter <= notBefore) {
        throw new BadRequestError({ message: "Certificate notAfter date must be after notBefore date" });
      }
      const diffMs = notAfter.getTime() - notBefore.getTime();
      validityDays = Math.max(1, Math.floor(diffMs / (1000 * 60 * 60 * 24)));
    } else if (notAfter) {
      const diffMs = notAfter.getTime() - Date.now();
      if (diffMs <= 0) {
        throw new BadRequestError({ message: "Certificate notAfter date must be in the future" });
      }
      validityDays = Math.max(1, Math.floor(diffMs / (1000 * 60 * 60 * 24)));
    } else {
      validityDays = parseTtlToDays(validity.ttl);
    }

    const sanToGeneralName = (san: { type: CertSubjectAlternativeNameType; value: string }) => {
      switch (san.type) {
        case CertSubjectAlternativeNameType.DNS_NAME:
          return { DnsName: san.value };
        case CertSubjectAlternativeNameType.IP_ADDRESS:
          return { IpAddress: san.value };
        case CertSubjectAlternativeNameType.EMAIL:
          return { Rfc822Name: san.value };
        case CertSubjectAlternativeNameType.URI:
          return { UniformResourceIdentifier: san.value };
        case CertSubjectAlternativeNameType.UPN:
          return { OtherName: { TypeId: getSanOtherNameOid(san.type)!, Value: san.value } };
        default:
          return { DnsName: san.value };
      }
    };

    if (!certificateArn) {
      const apiPassthroughSubject = buildAwsPcaApiPassthroughSubject({
        csr,
        csrPem,
        commonName,
        organization,
        organizationalUnit,
        country,
        state,
        locality
      });

      const apiPassthrough: ApiPassthrough = {};
      if (Object.keys(apiPassthroughSubject).length > 0) {
        apiPassthrough.Subject = apiPassthroughSubject;
      }
      if (altNames && altNames.length > 0) {
        apiPassthrough.Extensions = {
          SubjectAlternativeNames: altNames.map(sanToGeneralName)
        };
      }
      if (customExtensions?.length) {
        assertAwsPcaCustomExtensionLimit(customExtensions.length);

        apiPassthrough.Extensions = {
          ...apiPassthrough.Extensions,
          CustomExtensions: customExtensions.map((extension) => ({
            ObjectIdentifier: extension.oid,
            Value: extension.value,
            Critical: extension.critical
          }))
        };
      }

      // Get signing algorithm from the CA's key type (not the leaf key type)
      const { signingAlgorithm: awsSigningAlgorithm, usageMode } = await describeCaForIssuance(
        pcaClient,
        certificateAuthorityArn
      );

      const templateArn = resolveAwsPcaTemplateArn({ basicConstraints, usageMode });

      if (skLeaf && !resume && onSubmitted) await onSubmitted({ privateKey: skLeaf });

      const issueResult = await issueCertificateInPlace({
        pcaClient,
        input: {
          CertificateAuthorityArn: certificateAuthorityArn,
          Csr: Buffer.from(csrPem),
          SigningAlgorithm: awsSigningAlgorithm,
          TemplateArn: templateArn,
          IdempotencyToken: buildIdempotencyToken(idempotencyKey),
          ...(Object.keys(apiPassthrough).length > 0 && { ApiPassthrough: apiPassthrough }),
          Validity: {
            Type: ValidityPeriodType.DAYS,
            Value: validityDays
          }
        },
        unconfirmedError: (reason, error) => {
          logger.warn(error, `AWS Private CA did not confirm IssueCertificate [caId=${caId}]`);
          return new CaOrderOutcomeUnknownError(
            `AWS Private CA didn't confirm the certificate request (${reason}). ${commonName ? `A certificate for '${commonName}'` : "The certificate"} may have been issued in AWS Private CA: check there before requesting it again.`
          );
        }
      });

      if (!issueResult.CertificateArn) {
        throw new BadRequestError({ message: "AWS PCA did not return a certificate ARN" });
      }

      certificateArn = issueResult.CertificateArn;
      if (onSubmitted) await onSubmitted({ certificateArn });
    }

    if (!skLeaf && !csrPem) {
      throw new BadRequestError({
        message: `The key for the AWS Private CA certificate ${certificateArn} was not saved, so it can't be completed. Request the certificate again.`
      });
    }

    const { certificate: certificatePem, certificateChain: certificateChainPem } = await getIssuedCertificate(
      pcaClient,
      certificateArn
    );

    let certObj: x509.X509Certificate;
    try {
      certObj = new x509.X509Certificate(certificatePem);
    } catch (error) {
      throw new BadRequestError({
        message: `Failed to parse certificate from AWS PCA: ${error instanceof Error ? error.message : "Unknown error"}`
      });
    }

    if (!isRequestKeyOfCertificate({ privateKeyPem: skLeaf, csrPem }, certObj)) {
      throw new BadRequestError({
        message: `AWS Private CA '${awsPcaCa.name}' returned a certificate for ${certificateArn} whose public key doesn't match this request's key. Request the certificate again.`
      });
    }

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

    let certificateId: string;

    const parsedFields = extractExternallyIssuedCertificateFields(certObj, customExtensions);

    await certificateDAL.transaction(async (tx) => {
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
          renewedFromCertificateId: isRenewal && originalCertificateId ? originalCertificateId : null
        },
        tx
      );

      certificateId = cert.id;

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

      if (profileId && validity?.ttl && certificateProfileDAL) {
        const profile = await certificateProfileDAL.findById(profileId, tx);
        if (profile) {
          const finalRenewBeforeDays = calculateFinalRenewBeforeDays(undefined, validity.ttl);

          if (finalRenewBeforeDays !== undefined) {
            await certificateDAL.updateById(
              cert.id,
              {
                renewBeforeDays: finalRenewBeforeDays
              },
              tx
            );
          }
        }
      }
    });

    return {
      certificate: certificatePem,
      certificateChain: certificateChainPem,
      privateKey: skLeaf || "",
      serialNumber: certObj.serialNumber,
      certificateId: certificateId!,
      ca: awsPcaCa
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
    if (!ca.externalCa || ca.externalCa.type !== CaType.AWS_PCA) {
      throw new BadRequestError({ message: "CA is not an AWS Private Certificate Authority" });
    }

    const awsPcaCa = castDbEntryToAwsPcaCertificateAuthority(ca);
    const { appConnectionId, certificateAuthorityArn, region } = awsPcaCa.configuration;

    const pcaClient = await createPcaClient({
      appConnectionId,
      region,
      appConnectionDAL,
      kmsDataKeyService,
      instanceConfigService
    });

    const revocationReason = CRL_REASON_TO_REVOCATION_REASON_MAP[reason];

    try {
      const revokeResult = await pcaClient.send(
        new RevokeCertificateCommand({
          CertificateAuthorityArn: certificateAuthorityArn,
          CertificateSerial: serialNumber,
          RevocationReason: revocationReason
        })
      );
      logger.info(revokeResult, "AWS PCA RevokeCertificate result");
    } catch (err) {
      if (!(err instanceof RequestAlreadyProcessedException)) throw err;
      logger.info(
        `AWS PCA certificate already revoked upstream, treating as success [caId=${caId}] [serialNumber=${serialNumber}]`
      );
      return { alreadyRevoked: true };
    }
    return { alreadyRevoked: false };
  };

  return {
    createCertificateAuthority,
    updateCertificateAuthority,
    listCertificateAuthorities,
    orderCertificate,
    revokeCertificate
  };
};
