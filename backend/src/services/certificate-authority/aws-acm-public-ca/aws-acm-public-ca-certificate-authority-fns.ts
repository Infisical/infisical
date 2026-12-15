/* eslint-disable no-await-in-loop */
import {
  ACMClient,
  CertificateExport,
  CertificateStatus,
  DescribeCertificateCommand,
  ExportCertificateCommand,
  ListCertificatesCommand,
  RenewCertificateCommand,
  RequestCertificateCommand,
  RevocationReason,
  RevokeCertificateCommand,
  ValidationMethod
} from "@aws-sdk/client-acm";
import { GetHostedZoneCommand } from "@aws-sdk/client-route-53";
import * as x509 from "@peculiar/x509";
import RE2 from "re2";

import { TableName } from "@app/db/schemas";
import type { TActorContext } from "@app/domains/lib/actor-context";
import { TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";
import { TKmsDataKeyService, TKmsKeyService } from "@app/domains/platform/kms-core/ce/module";
import { crypto } from "@app/lib/crypto/cryptography";
import { BadRequestError, NotFoundError } from "@app/lib/errors";
import { ProcessedPermissionRules } from "@app/lib/knex/permission-filter-utils";
import { logger } from "@app/lib/logger";
import { TAppConnectionDALFactory } from "@app/services/app-connection/app-connection-dal";
import { AppConnection, AWSRegion } from "@app/services/app-connection/app-connection-enums";
import { TAppConnectionServiceFactory } from "@app/services/app-connection/app-connection-service";
import { buildIdempotencyToken } from "@app/services/certificate-common/certificate-issuance-utils";
import { CertificateRequestCancelledError } from "@app/services/certificate-common/certificate-request-errors";
import { ExternalMetadataSchema } from "@app/services/certificate-common/external-metadata-schemas";
import { TCertificateProfileDALFactory } from "@app/services/certificate-profile/certificate-profile-dal";
import { TCertificateBodyDALFactory } from "@app/services/certificate/certificate-body-dal";
import { TCertificateDALFactory } from "@app/services/certificate/certificate-dal";
import {
  extractExternallyIssuedCertificateFields,
  linkRenewedCertificate
} from "@app/services/certificate/certificate-fns";
import { TCertificateSecretDALFactory } from "@app/services/certificate/certificate-secret-dal";
import {
  CertKeyAlgorithm,
  CertStatus,
  CertSubjectAlternativeNameType,
  CrlReason
} from "@app/services/certificate/certificate-types";

import { TCertificateAuthorityDALFactory } from "../certificate-authority-dal";
import { CaStatus, CaType } from "../certificate-authority-enums";
import {
  awsInstanceCredentialsMissingError,
  awsTransientError,
  caAppConnectionNotFoundError,
  caNotFoundError,
  duplicateCaNameError,
  externalCaNotSavedError,
  isAwsInstanceCredentialsMissing,
  isAwsTransientError
} from "../certificate-authority-errors";
import { buildRoute53Client, route53UpsertRecord } from "../dns-providers/route53";
import { TExternalCertificateAuthorityDALFactory } from "../external-certificate-authority-dal";
import { createAcmClient, resolveDnsAwsConnection } from "./aws-acm-public-ca-certificate-authority-client";
import { AwsAcmValidationMethod } from "./aws-acm-public-ca-certificate-authority-enums";
import { AcmPendingError, AcmTerminalError } from "./aws-acm-public-ca-certificate-authority-errors";
import {
  TAwsAcmPublicCaCertificateAuthority,
  TCreateAwsAcmPublicCaCertificateAuthorityDTO,
  TUpdateAwsAcmPublicCaCertificateAuthorityDTO
} from "./aws-acm-public-ca-certificate-authority-types";
import {
  generateAcmPassphrase,
  mapCertKeyAlgorithmToAcm,
  validateAcmIssuanceInputs
} from "./aws-acm-public-ca-certificate-authority-validators";

const CRL_REASON_TO_ACM_REVOCATION_REASON_MAP: Record<CrlReason, RevocationReason> = {
  [CrlReason.UNSPECIFIED]: RevocationReason.UNSPECIFIED,
  [CrlReason.KEY_COMPROMISE]: RevocationReason.KEY_COMPROMISE,
  [CrlReason.CA_COMPROMISE]: RevocationReason.CA_COMPROMISE,
  [CrlReason.AFFILIATION_CHANGED]: RevocationReason.AFFILIATION_CHANGED,
  [CrlReason.SUPERSEDED]: RevocationReason.SUPERSEDED,
  [CrlReason.CESSATION_OF_OPERATION]: RevocationReason.CESSATION_OF_OPERATION,
  [CrlReason.CERTIFICATE_HOLD]: RevocationReason.CERTIFICATE_HOLD,
  [CrlReason.PRIVILEGE_WITHDRAWN]: RevocationReason.PRIVILEGE_WITHDRAWN,
  [CrlReason.A_A_COMPROMISE]: RevocationReason.A_A_COMPROMISE
};

type TAwsAcmPublicCaCertificateAuthorityFnsDeps = {
  appConnectionDAL: Pick<TAppConnectionDALFactory, "findById" | "updateById">;
  appConnectionService: Pick<TAppConnectionServiceFactory, "validateAppConnectionUsageById">;
  certificateAuthorityDAL: Pick<
    TCertificateAuthorityDALFactory,
    "create" | "transaction" | "findByIdWithAssociatedCa" | "updateById" | "findWithAssociatedCa" | "findById"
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
  certificateProfileDAL?: Pick<TCertificateProfileDALFactory, "findByIdWithConfigs">;
  instanceConfigService: TInstanceConfigService;
};

export const castDbEntryToAwsAcmPublicCaCertificateAuthority = (
  ca: Awaited<ReturnType<TCertificateAuthorityDALFactory["findByIdWithAssociatedCa"]>>
): TAwsAcmPublicCaCertificateAuthority => {
  if (!ca.externalCa?.id) {
    throw new BadRequestError({ message: "Malformed AWS ACM Public Certificate Authority" });
  }

  if (!ca.externalCa.appConnectionId) {
    throw new BadRequestError({
      message: "AWS app connection ID is missing from certificate authority configuration"
    });
  }

  const configuration = ca.externalCa.configuration as {
    dnsAppConnectionId?: string;
    hostedZoneId?: string;
    region: AWSRegion;
  };

  if (!configuration.region || !configuration.dnsAppConnectionId || !configuration.hostedZoneId) {
    throw new BadRequestError({
      message: "AWS ACM configuration is incomplete — region, Route 53 connection, and hosted zone ID are required"
    });
  }

  return {
    id: ca.id,
    type: CaType.AWS_ACM_PUBLIC_CA,
    enableDirectIssuance: ca.enableDirectIssuance,
    hasDeleteProtection: ca.hasDeleteProtection,
    name: ca.name,
    projectId: ca.projectId,
    configuration: {
      appConnectionId: ca.externalCa.appConnectionId,
      dnsAppConnectionId: configuration.dnsAppConnectionId,
      hostedZoneId: configuration.hostedZoneId,
      region: configuration.region
    },
    status: ca.status as CaStatus
  };
};

export const AwsAcmPublicCaCertificateAuthorityFns = ({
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
}: TAwsAcmPublicCaCertificateAuthorityFnsDeps) => {
  const validateAwsConnection = async ({
    appConnectionId,
    dnsAppConnectionId,
    projectId,
    actor
  }: {
    appConnectionId: string;
    dnsAppConnectionId?: string;
    projectId: string;
    actor: TActorContext;
  }) => {
    const appConnection = await appConnectionDAL.findById(appConnectionId);
    if (!appConnection) {
      throw caAppConnectionNotFoundError(appConnectionId, AppConnection.AWS);
    }
    if (appConnection.app !== AppConnection.AWS) {
      throw new BadRequestError({
        message: `App connection with ID '${appConnectionId}' is not an AWS connection`
      });
    }
    await appConnectionService.validateAppConnectionUsageById(
      appConnection.app as AppConnection,
      { connectionId: appConnectionId, projectId },
      actor
    );

    if (dnsAppConnectionId && dnsAppConnectionId !== appConnectionId) {
      const dnsAppConnection = await appConnectionDAL.findById(dnsAppConnectionId);
      if (!dnsAppConnection) {
        throw new NotFoundError({ message: `DNS app connection with ID '${dnsAppConnectionId}' not found` });
      }
      if (dnsAppConnection.app !== AppConnection.AWS) {
        throw new BadRequestError({
          message: `DNS app connection with ID '${dnsAppConnectionId}' is not an AWS connection`
        });
      }
      await appConnectionService.validateAppConnectionUsageById(
        dnsAppConnection.app as AppConnection,
        { connectionId: dnsAppConnectionId, projectId },
        actor
      );
    }
  };

  const assertAcmReachableForSetup = async (appConnectionId: string, region: AWSRegion) => {
    let acmClient: Awaited<ReturnType<typeof createAcmClient>> | undefined;
    try {
      acmClient = await createAcmClient({
        appConnectionId,
        region,
        appConnectionDAL,
        kmsDataKeyService,
        instanceConfigService
      });
      await acmClient.send(new ListCertificatesCommand({ MaxItems: 1 }));
    } catch (error) {
      // Building the client also assumes the connection's role through STS, which is the caller's to fix, but it
      // decrypts the connection and reads instance config too; only errors AWS returned become a 400.
      const isAwsError = error instanceof Error && "$metadata" in error;
      const logMessage = `AWS ACM setup check failed [region=${region}] [appConnectionId=${appConnectionId}]`;
      if (!acmClient && isAwsInstanceCredentialsMissing(error)) {
        logger.warn(error, logMessage);
        throw awsInstanceCredentialsMissingError("AWS connection");
      }
      if (!acmClient && !isAwsError) throw error;
      logger.warn(error, logMessage);
      // AWS denial text names the calling principal and the role ARN, so only the error name is returned.
      const errorName = isAwsError ? (error as Error).name : "UnknownError";
      if (isAwsTransientError(error)) {
        throw awsTransientError(acmClient ? "AWS Certificate Manager" : "AWS STS", error as Error);
      }
      if (!acmClient) {
        throw new BadRequestError({
          message: `AWS refused to let Infisical assume the AWS connection's role (${errorName}). Check the connection's credentials and the role's trust policy, then try again.`
        });
      }
      throw new BadRequestError({
        message: `Could not reach AWS Certificate Manager in region '${region}' (${errorName}). Check the AWS connection's credentials and that it can call acm:ListCertificates in that region, then try again.`
      });
    }
  };

  const assertHostedZoneReachableForSetup = async (
    dnsConnection: Parameters<typeof buildRoute53Client>[0],
    dnsAppConnectionId: string,
    hostedZoneId: string
  ) => {
    let route53Client: Awaited<ReturnType<typeof buildRoute53Client>> | undefined;
    try {
      route53Client = await buildRoute53Client(dnsConnection, instanceConfigService);
      await route53Client.send(new GetHostedZoneCommand({ Id: hostedZoneId }));
    } catch (error) {
      // Same as the ACM check: building the client assumes the connection's role, and AWS denial text names the
      // calling principal and the role ARN.
      const isAwsError = error instanceof Error && "$metadata" in error;
      const shownZoneId = hostedZoneId.length > 64 ? `${hostedZoneId.slice(0, 64)}...` : hostedZoneId;
      const logMessage = `Route 53 hosted zone setup check failed [hostedZoneId=${shownZoneId}] [dnsAppConnectionId=${dnsAppConnectionId}]`;
      if (!route53Client && isAwsInstanceCredentialsMissing(error)) {
        logger.warn(error, logMessage);
        throw awsInstanceCredentialsMissingError("Route 53 connection");
      }
      if (!route53Client && !isAwsError) throw error;
      logger.warn(error, logMessage);
      const errorName = isAwsError ? (error as Error).name : "UnknownError";
      if (isAwsTransientError(error)) {
        throw awsTransientError(route53Client ? "Route 53" : "AWS STS", error as Error);
      }
      if (!route53Client) {
        throw new BadRequestError({
          message: `AWS refused to let Infisical assume the Route 53 connection's role (${errorName}). Check the connection's credentials and the role's trust policy, then try again.`
        });
      }
      if (errorName === "NoSuchHostedZone") {
        throw new BadRequestError({
          message: `Route 53 has no hosted zone '${shownZoneId}' that the Route 53 connection can see. Check the hosted zone ID, then try again.`
        });
      }
      throw new BadRequestError({
        message: `Could not access Route 53 hosted zone '${shownZoneId}' (${errorName}). Check the Route 53 connection's credentials, that it can call route53:GetHostedZone, and the hosted zone ID, then try again.`
      });
    }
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
    configuration: TCreateAwsAcmPublicCaCertificateAuthorityDTO["configuration"];
    actor: TActorContext;
  }) => {
    const { appConnectionId, dnsAppConnectionId, hostedZoneId, region } = configuration;

    await validateAwsConnection({ appConnectionId, dnsAppConnectionId, projectId, actor });

    // Smoke-test both connections up front — ACM via ListCertificates (no single "get CA" resource),
    // and Route 53 via GetHostedZone so a misconfigured DNS connection / wrong zone ID fails
    // synchronously here instead of mid-issuance.
    await assertAcmReachableForSetup(appConnectionId, region);

    const dnsConnection = await resolveDnsAwsConnection({
      dnsAppConnectionId,
      appConnectionDAL,
      kmsDataKeyService
    });
    await assertHostedZoneReachableForSetup(dnsConnection, dnsAppConnectionId, hostedZoneId);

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
            type: CaType.AWS_ACM_PUBLIC_CA,
            configuration: {
              dnsAppConnectionId,
              hostedZoneId,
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

    return castDbEntryToAwsAcmPublicCaCertificateAuthority(caEntity);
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
    configuration: TUpdateAwsAcmPublicCaCertificateAuthorityDTO["configuration"];
    actor: TActorContext;
    name?: string;
  }) => {
    if (configuration) {
      const { appConnectionId, dnsAppConnectionId, hostedZoneId, region } = configuration;

      const ca = await certificateAuthorityDAL.findById(id);
      if (!ca) {
        throw caNotFoundError(id);
      }

      await validateAwsConnection({ appConnectionId, dnsAppConnectionId, projectId: ca.projectId, actor });

      await assertAcmReachableForSetup(appConnectionId, region);

      const dnsConnection = await resolveDnsAwsConnection({
        dnsAppConnectionId,
        appConnectionDAL,
        kmsDataKeyService
      });
      await assertHostedZoneReachableForSetup(dnsConnection, dnsAppConnectionId, hostedZoneId);
    }

    const updatedCa = await certificateAuthorityDAL.transaction(async (tx) => {
      if (configuration) {
        await externalCertificateAuthorityDAL.update(
          {
            caId: id,
            type: CaType.AWS_ACM_PUBLIC_CA
          },
          {
            appConnectionId: configuration.appConnectionId,
            configuration: {
              dnsAppConnectionId: configuration.dnsAppConnectionId,
              hostedZoneId: configuration.hostedZoneId,
              region: configuration.region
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

    return castDbEntryToAwsAcmPublicCaCertificateAuthority(updatedCa);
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
        [`${TableName.ExternalCertificateAuthority}.type` as "type"]: CaType.AWS_ACM_PUBLIC_CA
      },
      {},
      permissionFilters
    );

    return cas.map(castDbEntryToAwsAcmPublicCaCertificateAuthority);
  };

  /**
   * Issues (or renews) a certificate from AWS Certificate Manager.
   *
   * Idempotent via AWS's IdempotencyToken: retrying the same certificateId within
   * AWS's 1-hour window returns the same certificate ARN, so we don't need to persist
   * intermediate state across retries. The cert record is only created when everything
   * completes, in a single DB transaction. If DNS validation is still pending, this
   * function throws AcmPendingError and the queue retries.
   */
  const orderCertificate = async ({
    caId,
    profileId,
    commonName,
    altNames = [],
    keyAlgorithm = CertKeyAlgorithm.RSA_2048,
    isRenewal,
    originalCertificateId,
    certificateId,
    csr,
    validity,
    organization,
    organizationalUnit,
    country,
    state,
    locality,
    keyUsages = [],
    extendedKeyUsages = [],
    isCancelled,
    canWriteForRenewal,
    onRenewalAccepted,
    renewalAccepted,
    onOrderAccepted
  }: {
    caId: string;
    profileId?: string;
    commonName: string;
    altNames?: Array<{ type: CertSubjectAlternativeNameType; value: string }>;
    keyAlgorithm?: CertKeyAlgorithm;
    isRenewal?: boolean;
    originalCertificateId?: string;
    certificateId: string;
    csr?: string;
    validity?: { ttl?: string };
    organization?: string;
    organizationalUnit?: string;
    country?: string;
    state?: string;
    locality?: string;
    keyUsages?: string[];
    extendedKeyUsages?: string[];
    isCancelled?: () => Promise<boolean>;
    canWriteForRenewal?: (params: { submitsRenewal: boolean }) => Promise<boolean>;
    onRenewalAccepted?: () => Promise<void>;
    renewalAccepted?: boolean;
    onOrderAccepted?: () => Promise<void>;
  }) => {
    validateAcmIssuanceInputs({
      csr,
      keyAlgorithm,
      altNames,
      ttl: validity?.ttl,
      organization,
      organizationalUnit,
      country,
      state,
      locality,
      isRenewal
    });

    if (keyUsages.length > 0 || extendedKeyUsages.length > 0) {
      logger.info(
        `[caId=${caId}] AWS ACM overrides caller-specified key usages and extended key usages with its own current policy.`
      );
    }

    const ca = await certificateAuthorityDAL.findByIdWithAssociatedCa(caId);
    if (!ca.externalCa || ca.externalCa.type !== CaType.AWS_ACM_PUBLIC_CA) {
      throw new BadRequestError({ message: "CA is not an AWS ACM Public Certificate Authority" });
    }

    const acmCa = castDbEntryToAwsAcmPublicCaCertificateAuthority(ca);
    if (acmCa.status !== CaStatus.ACTIVE) {
      throw new BadRequestError({ message: "CA is disabled" });
    }

    const { appConnectionId, dnsAppConnectionId, hostedZoneId, region } = acmCa.configuration;

    // ACM ARNs are region-locked. On renewal this gets overwritten with the original
    // cert's region so the stored metadata stays consistent with the ARN even if the
    // CA's configured region was edited between issuance and renewal.
    let issuanceRegion: AWSRegion = region;

    const certificateManagerKmsId = await kmsDataKeyService.getProjectCertificateKmsKeyId(ca.projectId);

    const kmsEncryptor = await kmsKeyService.encryptWithKmsKey({ kmsId: certificateManagerKmsId });
    let certificateArn: string;
    let acmClient: ACMClient;

    if (isRenewal && originalCertificateId) {
      const originalCert = await certificateDAL.findById(originalCertificateId);
      if (!originalCert) {
        throw new BadRequestError({ message: `Original certificate ${originalCertificateId} not found` });
      }
      const parsedMetadata = ExternalMetadataSchema.safeParse(originalCert.externalMetadata);
      if (
        !parsedMetadata.success ||
        parsedMetadata.data.type !== CaType.AWS_ACM_PUBLIC_CA ||
        !parsedMetadata.data.arn
      ) {
        throw new BadRequestError({
          message: "Original certificate is missing AWS ACM metadata — cannot renew"
        });
      }
      certificateArn = parsedMetadata.data.arn;
      issuanceRegion = parsedMetadata.data.region;

      acmClient = await createAcmClient({
        appConnectionId,
        region: issuanceRegion,
        appConnectionDAL,
        kmsDataKeyService,
        instanceConfigService
      });

      const describe = await acmClient.send(new DescribeCertificateCommand({ CertificateArn: certificateArn }));
      const detail = describe.Certificate;
      if (!detail) {
        throw new BadRequestError({ message: `ACM did not return details for certificate ${certificateArn}` });
      }
      // ACM serials may come back colon-separated hex (e.g., "0a:1b:..."), our DB stores plain hex —
      // normalize both before comparing.
      const normalizeSerial = (s?: string | null) => s?.split(":").join("").toLowerCase() ?? "";
      const storedSerial = normalizeSerial(originalCert.serialNumber);
      const awsSerial = normalizeSerial(detail.Serial);
      const alreadyRenewedByAws = Boolean(awsSerial && storedSerial && awsSerial !== storedSerial);

      if (!alreadyRenewedByAws) {
        const renewalInProgress =
          Boolean(renewalAccepted) || detail.RenewalSummary?.RenewalStatus === "PENDING_VALIDATION";
        const mayWrite = (await canWriteForRenewal?.({ submitsRenewal: !renewalInProgress })) ?? true;
        if (mayWrite && detail.DomainValidationOptions) {
          const dnsConnection = await resolveDnsAwsConnection({
            dnsAppConnectionId,
            appConnectionDAL,
            kmsDataKeyService
          });
          for (const dv of detail.DomainValidationOptions) {
            if (dv.ResourceRecord?.Name && dv.ResourceRecord?.Value) {
              await route53UpsertRecord(
                dnsConnection,
                hostedZoneId,
                {
                  name: dv.ResourceRecord.Name,
                  type: "CNAME",
                  value: dv.ResourceRecord.Value
                },
                instanceConfigService
              );
            }
          }
        }

        if (!renewalInProgress) {
          await canWriteForRenewal?.({ submitsRenewal: true });
          await acmClient.send(new RenewCertificateCommand({ CertificateArn: certificateArn }));
        }
        await onRenewalAccepted?.();

        const afterRenew = await acmClient.send(new DescribeCertificateCommand({ CertificateArn: certificateArn }));
        const renewStatus = afterRenew.Certificate?.RenewalSummary?.RenewalStatus;
        if (renewStatus === "FAILED") {
          throw new AcmTerminalError(`AWS ACM renewal failed for ${certificateArn}`);
        }
        // ExportCertificate keeps returning the original cert until ACM has fully re-issued the
        // renewed one. Serial number changing is the ground-truth signal that a new cert body
        // exists; NotAfter and RenewalStatus can lag or be misleading.
        const newSerial = normalizeSerial(afterRenew.Certificate?.Serial);
        const renewalComplete = Boolean(newSerial && storedSerial && newSerial !== storedSerial);
        if (!renewalComplete) {
          throw new AcmPendingError(
            `AWS ACM renewal for ${certificateArn} has not completed yet (status=${renewStatus ?? "unknown"})`
          );
        }
      }
    } else {
      // New issuance — use the CA's configured region.
      acmClient = await createAcmClient({
        appConnectionId,
        region,
        appConnectionDAL,
        kmsDataKeyService,
        instanceConfigService
      });

      const domainName = commonName || (altNames.length > 0 ? altNames[0].value : "");
      if (!domainName) {
        throw new BadRequestError({ message: "AWS ACM requires a DomainName (common name or first SAN)" });
      }
      const subjectAlternativeNames = altNames.map((s) => s.value);

      const idempotencyToken = buildIdempotencyToken(certificateId);

      const requestResult = await acmClient.send(
        new RequestCertificateCommand({
          DomainName: domainName,
          SubjectAlternativeNames: subjectAlternativeNames.length > 0 ? subjectAlternativeNames : undefined,
          KeyAlgorithm: mapCertKeyAlgorithmToAcm(keyAlgorithm),
          ValidationMethod: ValidationMethod.DNS,
          IdempotencyToken: idempotencyToken,
          Options: { Export: CertificateExport.ENABLED }
        })
      );

      if (!requestResult.CertificateArn) {
        throw new BadRequestError({ message: "AWS ACM did not return a certificate ARN" });
      }
      certificateArn = requestResult.CertificateArn;
      await onOrderAccepted?.();

      const describe = await acmClient.send(new DescribeCertificateCommand({ CertificateArn: certificateArn }));
      const detail = describe.Certificate;
      if (!detail) {
        throw new BadRequestError({ message: `ACM did not return details for certificate ${certificateArn}` });
      }

      if (detail.DomainValidationOptions) {
        const dnsConnection = await resolveDnsAwsConnection({
          dnsAppConnectionId,
          appConnectionDAL,
          kmsDataKeyService
        });
        for (const dv of detail.DomainValidationOptions) {
          if (dv.ResourceRecord?.Name && dv.ResourceRecord?.Value) {
            await route53UpsertRecord(
              dnsConnection,
              hostedZoneId,
              {
                name: dv.ResourceRecord.Name,
                type: "CNAME",
                value: dv.ResourceRecord.Value
              },
              instanceConfigService
            );
          }
        }
      }

      if (detail.Status === CertificateStatus.PENDING_VALIDATION) {
        throw new AcmPendingError(`AWS ACM certificate ${certificateArn} is still pending DNS validation`);
      }
      if (
        detail.Status === CertificateStatus.FAILED ||
        detail.Status === CertificateStatus.VALIDATION_TIMED_OUT ||
        detail.Status === CertificateStatus.REVOKED ||
        detail.Status === CertificateStatus.EXPIRED
      ) {
        throw new AcmTerminalError(`AWS ACM certificate ${certificateArn} is in terminal status: ${detail.Status}`);
      }
    }

    const passphrase = generateAcmPassphrase();
    let exportResult;
    try {
      exportResult = await acmClient.send(
        new ExportCertificateCommand({
          CertificateArn: certificateArn,
          Passphrase: Buffer.from(passphrase, "utf8")
        })
      );
    } catch (error) {
      // Right after RenewCertificate succeeds, ACM sometimes hasn't fully established the export
      // relation for the renewed cert body yet and returns "must have at least one relation of type
      // EXPORT". This is transient — let the queue retry loop handle it.
      if (error instanceof Error && new RE2("relation of type EXPORT", "i").test(error.message)) {
        throw new AcmPendingError(`AWS ACM export not yet available for ${certificateArn} (${error.message})`);
      }
      throw error;
    }

    if (!exportResult.Certificate || !exportResult.PrivateKey) {
      throw new BadRequestError({
        message: `AWS ACM ExportCertificate did not return certificate body or private key for ${certificateArn}`
      });
    }

    const certificatePem = exportResult.Certificate;
    const certificateChainPem = exportResult.CertificateChain || "";
    const encryptedPrivateKeyPem = exportResult.PrivateKey;

    // Decrypt AWS's encrypted private key with the ephemeral passphrase, then re-serialize as plain PKCS8.
    const privateKeyObj = crypto.nativeCrypto.createPrivateKey({
      key: encryptedPrivateKeyPem,
      format: "pem",
      passphrase
    });
    const privateKeyPem = privateKeyObj.export({ format: "pem", type: "pkcs8" }) as string;

    let certObj: x509.X509Certificate;
    try {
      certObj = new x509.X509Certificate(certificatePem);
    } catch (error) {
      throw new BadRequestError({
        message: `Failed to parse certificate from AWS ACM: ${error instanceof Error ? error.message : "Unknown error"}`
      });
    }

    const { cipherTextBlob: encryptedCertificate } = await kmsEncryptor({
      plainText: Buffer.from(new Uint8Array(certObj.rawData))
    });

    const { cipherTextBlob: encryptedCertificateChain } = await kmsEncryptor({
      plainText: Buffer.from(certificateChainPem)
    });

    const { cipherTextBlob: encryptedPrivateKey } = await kmsEncryptor({
      plainText: Buffer.from(privateKeyPem)
    });

    const parsedFields = extractExternallyIssuedCertificateFields(certObj);

    const externalMetadata = ExternalMetadataSchema.parse({
      type: CaType.AWS_ACM_PUBLIC_CA,
      arn: certificateArn,
      region: issuanceRegion,
      validationMethod: AwsAcmValidationMethod.DNS
    });

    if (isCancelled && (await isCancelled())) {
      throw new CertificateRequestCancelledError();
    }

    let newCertId: string;
    await certificateDAL.transaction(async (tx) => {
      const cert = await certificateDAL.create(
        {
          ...parsedFields,
          caId: ca.id,
          profileId,
          status: CertStatus.ACTIVE,
          projectId: ca.projectId,
          externalMetadata,
          friendlyName: parsedFields.commonName ?? commonName,
          commonName: parsedFields.commonName ?? commonName,
          altNames: parsedFields.altNames ?? altNames.map((san) => san.value).join(","),
          keyAlgorithm: parsedFields.keyAlgorithm ?? keyAlgorithm,
          renewedFromCertificateId: isRenewal && originalCertificateId ? originalCertificateId : null
        },
        tx
      );

      newCertId = cert.id;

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

      await certificateSecretDAL.create(
        {
          certId: cert.id,
          encryptedPrivateKey
        },
        tx
      );

      if (profileId && certificateProfileDAL) {
        const profile = await certificateProfileDAL.findByIdWithConfigs(profileId, tx);
        if (profile?.apiConfig?.autoRenew && profile.apiConfig.renewBeforeDays) {
          await certificateDAL.updateById(cert.id, { renewBeforeDays: profile.apiConfig.renewBeforeDays }, tx);
        }
      }
    });

    return {
      certificate: certificatePem,
      certificateChain: certificateChainPem,
      privateKey: privateKeyPem,
      serialNumber: certObj.serialNumber,
      certificateId: newCertId!,
      ca: acmCa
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
    if (!ca.externalCa || ca.externalCa.type !== CaType.AWS_ACM_PUBLIC_CA) {
      throw new BadRequestError({ message: "CA is not an AWS ACM Public Certificate Authority" });
    }

    const acmCa = castDbEntryToAwsAcmPublicCaCertificateAuthority(ca);
    const { appConnectionId } = acmCa.configuration;

    // ACM revokes by ARN, not serial number. Look up the ARN from the cert's externalMetadata.
    const cert = await certificateDAL.findOneLiveFirst({ caId, serialNumber });
    if (!cert) {
      throw new NotFoundError({
        message: `Certificate with serial number '${serialNumber}' not found under CA '${caId}'`
      });
    }

    // If this certificate has been superseded by a renewal, the ARN now points at the renewed
    // cert body in AWS — hitting AWS RevokeCertificate would revoke the actively-served cert.
    // The superseded cert body is already gone from AWS, so skip the AWS call and let the caller
    // mark the DB row as REVOKED on its own.
    if (cert.renewedByCertificateId) {
      logger.info(
        `Skipping AWS ACM revoke for superseded certificate — ARN now points at renewed cert [certificateId=${cert.id}] [renewedByCertificateId=${cert.renewedByCertificateId}]`
      );
      return { alreadyRevoked: false };
    }

    const parsedMetadata = ExternalMetadataSchema.safeParse(cert.externalMetadata);
    if (!parsedMetadata.success || parsedMetadata.data.type !== CaType.AWS_ACM_PUBLIC_CA || !parsedMetadata.data.arn) {
      throw new BadRequestError({
        message: `Certificate '${cert.id}' is missing AWS ACM metadata — cannot resolve ARN for revocation`
      });
    }

    // ARNs are region-locked — use the cert's stored region, not the CA's current region.
    const acmClient = await createAcmClient({
      appConnectionId,
      region: parsedMetadata.data.region,
      appConnectionDAL,
      kmsDataKeyService,
      instanceConfigService
    });
    const revocationReason = CRL_REASON_TO_ACM_REVOCATION_REASON_MAP[reason];

    const certificateArn = parsedMetadata.data.arn;
    try {
      const result = await acmClient.send(
        new RevokeCertificateCommand({
          CertificateArn: certificateArn,
          RevocationReason: revocationReason
        })
      );
      logger.info(result, "AWS ACM RevokeCertificate result");
    } catch (error) {
      // ACM documents no "already revoked" error, so read the certificate's status back.
      const described = await acmClient
        .send(new DescribeCertificateCommand({ CertificateArn: certificateArn }))
        .catch((readError: unknown) => {
          logger.warn(
            readError,
            `Failed to read the AWS ACM certificate's status after a failed revoke [caId=${caId}] [certificateId=${cert.id}] [certificateArn=${certificateArn}]`
          );
          return null;
        });
      const detail = described?.Certificate;
      if (detail?.Status === CertificateStatus.REVOKED || detail?.RevokedAt) {
        logger.info(
          `AWS ACM certificate already revoked upstream, treating as success [caId=${caId}] [certificateId=${cert.id}] [certificateArn=${certificateArn}]`
        );
        return { alreadyRevoked: true };
      }
      throw new BadRequestError({
        message: `Failed to revoke certificate via AWS Certificate Manager: ${error instanceof Error ? error.message : "Unknown error"}`
      });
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

// Re-export for existing callers (queue, v3 service, approval fns, etc.).
export { validateAcmIssuanceInputs };
