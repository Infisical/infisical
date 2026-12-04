import * as x509 from "@peculiar/x509";
import acme, { CsrBuffer } from "acme-client";
import dns from "dns";
import { Knex } from "knex";
import net from "net";
import RE2 from "re2";

import { TableName } from "@app/db/schemas";
import type { TActorContext } from "@app/domains/lib/actor-context";
import { TGatewayConnectionService, TGatewayRoutingService } from "@app/domains/platform/gateway/ce/module";
import { TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";
import { TKmsDataKeyService, TKmsKeyService } from "@app/domains/platform/kms-core/ce/module";
import { TKeyStoreFactory } from "@app/keystore/keystore";
import { keyAlgorithmToAlgCfg } from "@app/lib/certificates/x509-fns";
import { getConfig } from "@app/lib/config/env";
import { crypto } from "@app/lib/crypto/cryptography";
import { delay } from "@app/lib/delay";
import { followCnameChain } from "@app/lib/dns";
import { BadRequestError, CryptographyError } from "@app/lib/errors";
import { isPrivateIp } from "@app/lib/ip/ipRange";
import { ProcessedPermissionRules } from "@app/lib/knex/permission-filter-utils";
import { logger } from "@app/lib/logger";
import { blockLocalAndPrivateIpAddresses, buildSsrfSafeAgent } from "@app/lib/validator";
import { TAppConnectionDALFactory } from "@app/services/app-connection/app-connection-dal";
import { AppConnection } from "@app/services/app-connection/app-connection-enums";
import { decryptAppConnection } from "@app/services/app-connection/app-connection-fns";
import { APP_CONNECTION_NAME_MAP } from "@app/services/app-connection/app-connection-maps";
import { TAppConnectionServiceFactory } from "@app/services/app-connection/app-connection-service";
import { TAwsConnection } from "@app/services/app-connection/aws/aws-connection-types";
import { TAzureDnsConnection } from "@app/services/app-connection/azure-dns/azure-dns-connection-types";
import { TCloudflareConnection } from "@app/services/app-connection/cloudflare/cloudflare-connection-types";
import { TDNSMadeEasyConnection } from "@app/services/app-connection/dns-made-easy/dns-made-easy-connection-types";
import { TGcpConnection } from "@app/services/app-connection/gcp/gcp-connection-types";
import { TPowerDnsConnection } from "@app/services/app-connection/powerdns/powerdns-connection-types";
import { TRfc2136Connection } from "@app/services/app-connection/rfc2136/rfc2136-connection-types";
import { TUltraDNSConnection } from "@app/services/app-connection/ultradns/ultradns-connection-types";
import { CertificateRequestCancelledError } from "@app/services/certificate-common/certificate-request-errors";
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
  CertKeyAlgorithm,
  CertKeyUsage,
  CertStatus
} from "@app/services/certificate/certificate-types";
import { TOidcIssuerServiceFactory } from "@app/services/oidc-issuer/oidc-issuer-service";
import { TPkiSubscriberDALFactory } from "@app/services/pki-subscriber/pki-subscriber-dal";
import { TPkiSyncDALFactory } from "@app/services/pki-sync/pki-sync-dal";
import { TPkiSyncQueueFactory } from "@app/services/pki-sync/pki-sync-queue";
import { triggerAutoSyncForSubscriber } from "@app/services/pki-sync/pki-sync-utils";

import { TCertificateAuthorityDALFactory } from "../certificate-authority-dal";
import { CaStatus, CaType } from "../certificate-authority-enums";
import {
  caAppConnectionNotFoundError,
  caNotFoundError,
  duplicateCaNameError,
  externalCaNotSavedError
} from "../certificate-authority-errors";
import { route53DeleteRecord, route53UpsertRecord } from "../dns-providers/route53";
import { TExternalCertificateAuthorityDALFactory } from "../external-certificate-authority-dal";
import { AcmeDnsProvider } from "./acme-certificate-authority-enums";
import { throwIfAcmeOrderAborted } from "./acme-certificate-authority-errors";
import { AcmeCertificateAuthorityCredentialsSchema } from "./acme-certificate-authority-schemas";
import {
  TAcmeCertificateAuthority,
  TCreateAcmeCertificateAuthorityDTO,
  TUpdateAcmeCertificateAuthorityDTO
} from "./acme-certificate-authority-types";
import { azureDnsDeleteTxtRecord, azureDnsInsertTxtRecord } from "./dns-providers/azure-dns";
import { cloudflareDeleteTxtRecord, cloudflareInsertTxtRecord } from "./dns-providers/cloudflare";
import { dnsMadeEasyDeleteTxtRecord, dnsMadeEasyInsertTxtRecord } from "./dns-providers/dns-made-easy";
import {
  gcpCloudDnsDeleteTxtRecord,
  gcpCloudDnsInsertTxtRecord,
  validateGcpCloudDnsZone
} from "./dns-providers/gcp-cloud-dns";
import { powerDnsDeleteTxtRecord, powerDnsInsertTxtRecord, TPowerDnsProviderDeps } from "./dns-providers/powerdns";
import { rfc2136DeleteTxtRecord, rfc2136InsertTxtRecord, validateRfc2136Zone } from "./dns-providers/rfc2136";
import { ultraDNSDeleteTxtRecord, ultraDNSInsertTxtRecord } from "./dns-providers/ultradns";

const UNCHANGED_CREDENTIAL_SENTINEL = "__INFISICAL_UNCHANGED__";

const validateDnsResolver = (resolver: string): void => {
  const appCfg = getConfig();

  if (appCfg.isDevelopmentMode) return;

  if (!net.isIP(resolver)) {
    throw new BadRequestError({ message: "DNS resolver must be a valid IP address, not a hostname" });
  }

  if (isPrivateIp(resolver) && !appCfg.ALLOW_INTERNAL_IP_CONNECTIONS) {
    throw new BadRequestError({ message: "Private/internal IP addresses are not allowed as DNS resolvers" });
  }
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

const calculateRenewalThreshold = (
  profileRenewBeforeDays: number | undefined,
  certificateTtlInDays: number
): number | undefined => {
  if (profileRenewBeforeDays === undefined) {
    return undefined;
  }

  if (profileRenewBeforeDays >= certificateTtlInDays) {
    return Math.max(1, certificateTtlInDays - 1);
  }

  return profileRenewBeforeDays;
};

const calculateFinalRenewBeforeDays = (
  profile: { apiConfig?: { autoRenew?: boolean; renewBeforeDays?: number } } | undefined,
  ttl: string
): number | undefined => {
  if (!profile?.apiConfig?.autoRenew || !profile.apiConfig.renewBeforeDays) {
    return undefined;
  }

  const certificateTtlInDays = parseTtlToDays(ttl);
  const renewBeforeDays = calculateRenewalThreshold(profile.apiConfig.renewBeforeDays, certificateTtlInDays);

  if (!renewBeforeDays) {
    return undefined;
  }

  return renewBeforeDays;
};

type TAcmeCertificateAuthorityFnsDeps = {
  appConnectionDAL: Pick<TAppConnectionDALFactory, "findById" | "update">;
  appConnectionService: Pick<TAppConnectionServiceFactory, "validateAppConnectionUsageById">;
  certificateAuthorityDAL: Pick<
    TCertificateAuthorityDALFactory,
    "create" | "transaction" | "findByIdWithAssociatedCa" | "updateById" | "findWithAssociatedCa" | "findById"
  >;
  externalCertificateAuthorityDAL: Pick<TExternalCertificateAuthorityDALFactory, "create" | "update" | "findOne">;
  certificateDAL: Pick<TCertificateDALFactory, "create" | "findById" | "transaction" | "updateById">;
  certificateBodyDAL: Pick<TCertificateBodyDALFactory, "create">;
  certificateSecretDAL: Pick<TCertificateSecretDALFactory, "create">;
  kmsDataKeyService: TKmsDataKeyService;
  kmsKeyService: TKmsKeyService;
  pkiSubscriberDAL: Pick<TPkiSubscriberDALFactory, "findById">;
  pkiSyncDAL: Pick<TPkiSyncDALFactory, "find">;
  pkiSyncQueue: Pick<TPkiSyncQueueFactory, "queuePkiSyncSyncCertificatesById">;
  certificateProfileDAL?: Pick<TCertificateProfileDALFactory, "findById">;
  gatewayConnectionService: Pick<TGatewayConnectionService, "getPlatformConnectionDetailsByGatewayId" | "withProxy">;
  gatewayRoutingService: Pick<TGatewayRoutingService, "resolveEffectiveGatewayId">;
  keyStore: Pick<TKeyStoreFactory, "acquireLock">;
  oidcIssuerService: Pick<TOidcIssuerServiceFactory, "signToken">;
  instanceConfigService: TInstanceConfigService;
};

type TOrderCertificateDeps = {
  appConnectionDAL: Pick<TAppConnectionDALFactory, "findById" | "update">;
  certificateAuthorityDAL: Pick<TCertificateAuthorityDALFactory, "findByIdWithAssociatedCa">;
  externalCertificateAuthorityDAL: Pick<TExternalCertificateAuthorityDALFactory, "update">;
  certificateDAL: Pick<TCertificateDALFactory, "create" | "findById" | "transaction" | "updateById">;
  certificateBodyDAL: Pick<TCertificateBodyDALFactory, "create">;
  certificateSecretDAL: Pick<TCertificateSecretDALFactory, "create">;
  kmsDataKeyService: TKmsDataKeyService;
  kmsKeyService: TKmsKeyService;
  certificateProfileDAL?: Pick<TCertificateProfileDALFactory, "findById">;
  gatewayConnectionService: Pick<TGatewayConnectionService, "getPlatformConnectionDetailsByGatewayId" | "withProxy">;
  gatewayRoutingService: Pick<TGatewayRoutingService, "resolveEffectiveGatewayId">;
  keyStore: Pick<TKeyStoreFactory, "acquireLock">;
  oidcIssuerService: Pick<TOidcIssuerServiceFactory, "signToken">;
  instanceConfigService: TInstanceConfigService;
};

type DBConfigurationColumn = {
  dnsProvider: string;
  directoryUrl: string;
  accountEmail: string;
  hostedZoneId: string;
  eabKid?: string;
  eabHmacKey?: string;
  dnsResolver?: string;
};

export const castDbEntryToAcmeCertificateAuthority = (
  ca: Awaited<ReturnType<TCertificateAuthorityDALFactory["findByIdWithAssociatedCa"]>>
): TAcmeCertificateAuthority & { credentials: Buffer | null | undefined } => {
  if (!ca.externalCa?.id) {
    throw new BadRequestError({ message: "Malformed ACME certificate authority" });
  }

  const dbConfigurationCol = ca.externalCa.configuration as DBConfigurationColumn;

  return {
    id: ca.id,
    type: CaType.ACME,
    enableDirectIssuance: ca.enableDirectIssuance,
    hasDeleteProtection: ca.hasDeleteProtection,
    name: ca.name,
    projectId: ca.projectId,
    credentials: ca.externalCa.credentials,
    configuration: {
      dnsAppConnectionId: ca.externalCa.dnsAppConnectionId as string,
      dnsProviderConfig: {
        provider: dbConfigurationCol.dnsProvider as AcmeDnsProvider,
        hostedZoneId: dbConfigurationCol.hostedZoneId
      },
      directoryUrl: dbConfigurationCol.directoryUrl,
      accountEmail: dbConfigurationCol.accountEmail,
      eabKid: dbConfigurationCol.eabKid,
      eabHmacKey: dbConfigurationCol.eabHmacKey,
      dnsResolver: dbConfigurationCol.dnsResolver
    },
    status: ca.status as CaStatus
  };
};

const DNS_PROPAGATION_MAX_RETRIES = 5;
const DNS_PROPAGATION_INTERVAL_MS = 2000;

const resolveAcmeChallengeCname = (recordName: string): Promise<string> =>
  followCnameChain(recordName, () => undefined);

const waitForDnsPropagation = async (
  lookupName: string,
  expectedValue: string,
  dnsResolver?: string
): Promise<void> => {
  const unquotedExpected = expectedValue.replace(new RE2('^"|"$', "g"), "");
  let attempts = 0;

  const resolver = new dns.promises.Resolver();
  if (dnsResolver) {
    resolver.setServers([dnsResolver]);
  }

  while (attempts < DNS_PROPAGATION_MAX_RETRIES) {
    attempts += 1;

    const found = await resolver // eslint-disable-line no-await-in-loop
      .resolveTxt(lookupName)
      .then((records) => records.some((chunks) => chunks.join("") === unquotedExpected))
      .catch(() => false);

    if (found) return;

    if (attempts < DNS_PROPAGATION_MAX_RETRIES) {
      await delay(DNS_PROPAGATION_INTERVAL_MS); // eslint-disable-line no-await-in-loop
    }
  }
};

export const ACME_DNS_PROVIDER_APP_CONNECTION_MAP: Record<AcmeDnsProvider, AppConnection> = {
  [AcmeDnsProvider.Route53]: AppConnection.AWS,
  [AcmeDnsProvider.Cloudflare]: AppConnection.Cloudflare,
  [AcmeDnsProvider.DNSMadeEasy]: AppConnection.DNSMadeEasy,
  [AcmeDnsProvider.AzureDNS]: AppConnection.AzureDNS,
  [AcmeDnsProvider.PowerDns]: AppConnection.PowerDns,
  [AcmeDnsProvider.GcpCloudDns]: AppConnection.GCP,
  [AcmeDnsProvider.UltraDNS]: AppConnection.UltraDNS,
  [AcmeDnsProvider.Rfc2136]: AppConnection.Rfc2136
};

export const validateDnsProviderAppConnection = (
  provider: AcmeDnsProvider,
  dnsAppConnectionId: string,
  app: string
) => {
  const requiredApp = ACME_DNS_PROVIDER_APP_CONNECTION_MAP[provider];
  if (app !== requiredApp) {
    throw new BadRequestError({
      message: `App connection with ID '${dnsAppConnectionId}' must be ${APP_CONNECTION_NAME_MAP[requiredApp]} for this DNS provider`
    });
  }
};

const getAcmeChallengeRecord = async (
  provider: AcmeDnsProvider,
  identifierValue: string,
  keyAuthorization: string
): Promise<{ recordName: string; recordValue: string }> => {
  let recordName: string;
  if (provider === AcmeDnsProvider.DNSMadeEasy || provider === AcmeDnsProvider.AzureDNS) {
    // For DNS Made Easy, we don't need to provide the domain name in the record name.
    recordName = "_acme-challenge";
  } else {
    recordName = `_acme-challenge.${identifierValue}`; // e.g., "_acme-challenge.example.com"
  }

  if (provider !== AcmeDnsProvider.DNSMadeEasy) {
    recordName = await resolveAcmeChallengeCname(recordName);
  }

  const recordValue = `"${keyAuthorization}"`; // must be double quoted
  return { recordName, recordValue };
};

export const executeAcmeOrder = async (
  {
    caId,
    profileId,
    subscriberId,
    commonName,
    altNames,
    csr,
    csrPrivateKey,
    keyUsages,
    extendedKeyUsages,
    ttl,
    signatureAlgorithm,
    keyAlgorithm,
    isRenewal,
    originalCertificateId,
    onProgress,
    isCancelled,
    abortSignal
  }: {
    caId: string;
    profileId?: string;
    subscriberId?: string;
    commonName: string;
    altNames?: string[];
    csr: CsrBuffer;
    csrPrivateKey?: string;
    keyUsages?: CertKeyUsage[];
    extendedKeyUsages?: CertExtendedKeyUsage[];
    ttl?: string;
    signatureAlgorithm?: string;
    keyAlgorithm?: string;
    isRenewal?: boolean;
    originalCertificateId?: string;
    onProgress?: (message: string) => Promise<void> | void;
    isCancelled?: () => Promise<boolean>;
    abortSignal?: AbortSignal;
  },
  deps: TOrderCertificateDeps
) => {
  const reportProgress = async (message: string) => {
    if (!onProgress) return;
    try {
      await onProgress(message);
    } catch (err) {
      logger.warn(err, `ACME executeAcmeOrder onProgress callback failed [caId=${caId}]`);
    }
  };
  const {
    appConnectionDAL,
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
    keyStore,
    oidcIssuerService,
    instanceConfigService
  } = deps;

  const powerDnsDeps: TPowerDnsProviderDeps = { gatewayConnectionService, gatewayRoutingService, keyStore };

  const ca = await certificateAuthorityDAL.findByIdWithAssociatedCa(caId);
  if (!ca.externalCa || ca.externalCa.type !== CaType.ACME) {
    throw new BadRequestError({ message: "CA is not an ACME CA" });
  }

  const acmeCa = castDbEntryToAcmeCertificateAuthority(ca);
  if (acmeCa.status !== CaStatus.ACTIVE) {
    throw new BadRequestError({ message: "CA is disabled" });
  }

  const certificateManagerKmsId = await kmsDataKeyService.getProjectCertificateKmsKeyId(ca.projectId);

  const kmsEncryptor = await kmsKeyService.encryptWithKmsKey({
    kmsId: certificateManagerKmsId
  });

  const kmsDecryptor = await kmsKeyService.decryptWithKmsKey({
    kmsId: certificateManagerKmsId
  });

  let accountKey: Buffer | undefined;
  if (acmeCa.credentials) {
    const decryptedCredentials = await kmsDecryptor({
      cipherTextBlob: acmeCa.credentials
    });

    const parsedCredentials = await AcmeCertificateAuthorityCredentialsSchema.parseAsync(
      JSON.parse(decryptedCredentials.toString("utf8"))
    );

    accountKey = Buffer.from(parsedCredentials.accountKey, "base64");
  }
  if (!accountKey) {
    accountKey = await acme.crypto.createPrivateRsaKey();
    const newCredentials = {
      accountKey: accountKey.toString("base64")
    };
    const { cipherTextBlob: encryptedNewCredentials } = await kmsEncryptor({
      plainText: Buffer.from(JSON.stringify(newCredentials))
    });
    await externalCertificateAuthorityDAL.update(
      {
        caId: acmeCa.id
      },
      {
        credentials: encryptedNewCredentials
      }
    );
  }

  await blockLocalAndPrivateIpAddresses(acmeCa.configuration.directoryUrl);

  const acmeClientOptions: acme.ClientOptions = {
    directoryUrl: acmeCa.configuration.directoryUrl,
    accountKey
  };

  if (acmeCa.configuration.eabKid && acmeCa.configuration.eabHmacKey) {
    acmeClientOptions.externalAccountBinding = {
      kid: acmeCa.configuration.eabKid,
      hmacKey: acmeCa.configuration.eabHmacKey
    };
  }

  const acmeClient = new acme.Client(acmeClientOptions);

  const appConnection = await appConnectionDAL.findById(acmeCa.configuration.dnsAppConnectionId);
  const connection = await decryptAppConnection(appConnection, kmsDataKeyService);

  await reportProgress("Submitting order to the certificate authority");

  const ssrfInterceptorId = acme.axios.interceptors.request.use(async (config) => {
    if (!config.url) return config;
    const agent = await buildSsrfSafeAgent(config.url);
    return {
      ...config,
      httpAgent: agent,
      httpsAgent: agent,
      maxRedirects: 0,
      ...(getConfig().SAFE_REQUEST_FORCE_DIRECT_EGRESS && { proxy: false as const })
    };
  });

  const order = acmeClient.auto({
    csr,
    email: acmeCa.configuration.accountEmail,
    challengePriority: ["dns-01"],
    // We skip the built-in challenge verification and rely on our challengeCreateFn/challengeRemoveFn
    // to handle DNS record management.
    skipChallengeVerification: true,
    termsOfServiceAgreed: true,

    challengeCreateFn: async (authz, challenge, keyAuthorization) => {
      if (challenge.type !== "dns-01") {
        throw new Error("Unsupported challenge type");
      }

      await reportProgress(`Setting up DNS verification for ${authz.identifier.value}`);

      const { recordName, recordValue } = await getAcmeChallengeRecord(
        acmeCa.configuration.dnsProviderConfig.provider,
        authz.identifier.value,
        keyAuthorization
      );

      switch (acmeCa.configuration.dnsProviderConfig.provider) {
        case AcmeDnsProvider.Route53: {
          await route53UpsertRecord(
            connection as TAwsConnection,
            acmeCa.configuration.dnsProviderConfig.hostedZoneId,
            {
              name: recordName,
              type: "TXT",
              value: recordValue,
              ttl: 30,
              comment: "Set ACME challenge TXT record"
            },
            instanceConfigService
          );
          break;
        }
        case AcmeDnsProvider.Cloudflare: {
          await cloudflareInsertTxtRecord(
            connection as TCloudflareConnection,
            acmeCa.configuration.dnsProviderConfig.hostedZoneId,
            recordName,
            recordValue
          );
          break;
        }
        case AcmeDnsProvider.DNSMadeEasy: {
          await dnsMadeEasyInsertTxtRecord(
            connection as TDNSMadeEasyConnection,
            acmeCa.configuration.dnsProviderConfig.hostedZoneId,
            recordName,
            recordValue
          );
          break;
        }
        case AcmeDnsProvider.AzureDNS: {
          await azureDnsInsertTxtRecord(
            connection as TAzureDnsConnection,
            acmeCa.configuration.dnsProviderConfig.hostedZoneId,
            recordName,
            recordValue,
            oidcIssuerService
          );
          break;
        }
        case AcmeDnsProvider.PowerDns: {
          await powerDnsInsertTxtRecord(
            connection as TPowerDnsConnection,
            acmeCa.configuration.dnsProviderConfig.hostedZoneId,
            recordName,
            recordValue,
            powerDnsDeps
          );
          break;
        }
        case AcmeDnsProvider.GcpCloudDns: {
          await gcpCloudDnsInsertTxtRecord(
            connection as TGcpConnection,
            { appConnectionDAL, kmsDataKeyService, oidcIssuerService, instanceConfigService },
            acmeCa.configuration.dnsProviderConfig.hostedZoneId,
            recordName,
            recordValue,
            keyStore,
            abortSignal
          );
          break;
        }
        case AcmeDnsProvider.UltraDNS: {
          await ultraDNSInsertTxtRecord(
            connection as TUltraDNSConnection,
            acmeCa.configuration.dnsProviderConfig.hostedZoneId,
            recordName,
            recordValue,
            { keyStore }
          );
          break;
        }
        case AcmeDnsProvider.Rfc2136: {
          await rfc2136InsertTxtRecord(
            connection as TRfc2136Connection,
            acmeCa.configuration.dnsProviderConfig.hostedZoneId,
            recordName,
            recordValue,
            { gatewayConnectionService, gatewayRoutingService, abortSignal }
          );
          break;
        }
        default: {
          throw new Error(`Unsupported DNS provider: ${acmeCa.configuration.dnsProviderConfig.provider as string}`);
        }
      }

      const lookupName =
        acmeCa.configuration.dnsProviderConfig.provider === AcmeDnsProvider.DNSMadeEasy ||
        acmeCa.configuration.dnsProviderConfig.provider === AcmeDnsProvider.AzureDNS
          ? recordName
          : `_acme-challenge.${authz.identifier.value}`;
      await reportProgress(`Waiting for DNS records to propagate for ${authz.identifier.value}`);
      await waitForDnsPropagation(lookupName, recordValue, acmeCa.configuration.dnsResolver);
      await reportProgress(`The certificate authority is validating ${authz.identifier.value}`);
    },
    challengeRemoveFn: async (authz, challenge, keyAuthorization) => {
      await reportProgress(`The certificate authority is issuing the certificate for ${authz.identifier.value}`);
      const { recordName, recordValue } = await getAcmeChallengeRecord(
        acmeCa.configuration.dnsProviderConfig.provider,
        authz.identifier.value,
        keyAuthorization
      );

      switch (acmeCa.configuration.dnsProviderConfig.provider) {
        case AcmeDnsProvider.Route53: {
          await route53DeleteRecord(
            connection as TAwsConnection,
            acmeCa.configuration.dnsProviderConfig.hostedZoneId,
            {
              name: recordName,
              type: "TXT",
              value: recordValue,
              ttl: 30,
              comment: "Delete ACME challenge TXT record"
            },
            instanceConfigService
          );
          break;
        }
        case AcmeDnsProvider.Cloudflare: {
          await cloudflareDeleteTxtRecord(
            connection as TCloudflareConnection,
            acmeCa.configuration.dnsProviderConfig.hostedZoneId,
            recordName,
            recordValue
          );
          break;
        }
        case AcmeDnsProvider.DNSMadeEasy: {
          await dnsMadeEasyDeleteTxtRecord(
            connection as TDNSMadeEasyConnection,
            acmeCa.configuration.dnsProviderConfig.hostedZoneId,
            recordName,
            recordValue
          );
          break;
        }
        case AcmeDnsProvider.AzureDNS: {
          await azureDnsDeleteTxtRecord(
            connection as TAzureDnsConnection,
            acmeCa.configuration.dnsProviderConfig.hostedZoneId,
            recordName,
            recordValue,
            oidcIssuerService
          );
          break;
        }
        case AcmeDnsProvider.PowerDns: {
          await powerDnsDeleteTxtRecord(
            connection as TPowerDnsConnection,
            acmeCa.configuration.dnsProviderConfig.hostedZoneId,
            recordName,
            recordValue,
            powerDnsDeps
          );
          break;
        }
        case AcmeDnsProvider.GcpCloudDns: {
          await gcpCloudDnsDeleteTxtRecord(
            connection as TGcpConnection,
            { appConnectionDAL, kmsDataKeyService, oidcIssuerService, instanceConfigService },
            acmeCa.configuration.dnsProviderConfig.hostedZoneId,
            recordName,
            recordValue,
            keyStore
          );
          break;
        }
        case AcmeDnsProvider.UltraDNS: {
          await ultraDNSDeleteTxtRecord(
            connection as TUltraDNSConnection,
            acmeCa.configuration.dnsProviderConfig.hostedZoneId,
            recordName,
            recordValue,
            { keyStore }
          );
          break;
        }
        case AcmeDnsProvider.Rfc2136: {
          await rfc2136DeleteTxtRecord(
            connection as TRfc2136Connection,
            acmeCa.configuration.dnsProviderConfig.hostedZoneId,
            recordName,
            recordValue,
            { gatewayConnectionService, gatewayRoutingService }
          );
          break;
        }
        default: {
          throw new Error(`Unsupported DNS provider: ${acmeCa.configuration.dnsProviderConfig.provider as string}`);
        }
      }
    }
  });

  const pem = await order.finally(() => acme.axios.interceptors.request.eject(ssrfInterceptorId));

  if (isCancelled && (await isCancelled())) {
    throw new CertificateRequestCancelledError();
  }
  throwIfAcmeOrderAborted(abortSignal);

  const [leafCert, ...intermediates] = acme.crypto.splitPemChain(pem);
  const certObj = new x509.X509Certificate(leafCert);

  const { cipherTextBlob: encryptedCertificate } = await kmsEncryptor({
    plainText: Buffer.from(new Uint8Array(certObj.rawData))
  });

  const certificateChainPem = intermediates.join("\n").trim();

  const { cipherTextBlob: encryptedCertificateChain } = await kmsEncryptor({
    plainText: Buffer.from(certificateChainPem)
  });

  const { cipherTextBlob: encryptedPrivateKey } = csrPrivateKey
    ? await kmsEncryptor({
        plainText: Buffer.from(csrPrivateKey)
      })
    : { cipherTextBlob: undefined };

  const parsedFields = extractExternallyIssuedCertificateFields(certObj);

  return certificateDAL.transaction(async (innerTx: Knex) => {
    const cert = await certificateDAL.create(
      {
        ...parsedFields,
        caId: ca.id,
        pkiSubscriberId: subscriberId,
        profileId,
        status: CertStatus.ACTIVE,
        projectId: ca.projectId,
        friendlyName: parsedFields.commonName ?? commonName,
        commonName: parsedFields.commonName ?? commonName,
        altNames: parsedFields.altNames ?? altNames?.join(","),
        keyUsages: parsedFields.keyUsages ?? keyUsages,
        extendedKeyUsages: parsedFields.extendedKeyUsages ?? extendedKeyUsages,
        keyAlgorithm: parsedFields.keyAlgorithm ?? keyAlgorithm,
        signatureAlgorithm: parsedFields.signatureAlgorithm ?? signatureAlgorithm,
        renewedFromCertificateId: isRenewal && originalCertificateId ? originalCertificateId : null
      },
      innerTx
    );

    if (isRenewal && originalCertificateId) {
      await linkRenewedCertificate(certificateDAL, originalCertificateId, cert.id, innerTx);
    }

    await certificateBodyDAL.create(
      {
        certId: cert.id,
        encryptedCertificate,
        encryptedCertificateChain
      },
      innerTx
    );

    if (encryptedPrivateKey !== undefined) {
      await certificateSecretDAL.create(
        {
          certId: cert.id,
          encryptedPrivateKey
        },
        innerTx
      );
    }

    if (profileId && ttl && certificateProfileDAL) {
      const profile = await certificateProfileDAL.findById(profileId, innerTx);
      if (profile) {
        const finalRenewBeforeDays = calculateFinalRenewBeforeDays(
          profile as { apiConfig?: { autoRenew?: boolean; renewBeforeDays?: number } },
          ttl
        );

        if (finalRenewBeforeDays !== undefined) {
          await certificateDAL.updateById(
            cert.id,
            {
              renewBeforeDays: finalRenewBeforeDays
            },
            innerTx
          );
        }
      }
    }

    return cert;
  });
};

export const AcmeCertificateAuthorityFns = ({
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
  certificateProfileDAL,
  gatewayConnectionService,
  gatewayRoutingService,
  keyStore,
  oidcIssuerService,
  instanceConfigService
}: TAcmeCertificateAuthorityFnsDeps) => {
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
    configuration: TCreateAcmeCertificateAuthorityDTO["configuration"];
    actor: TActorContext;
  }) => {
    if (crypto.isFipsModeEnabled()) {
      throw new CryptographyError({
        message: "ACME is currently not supported in FIPS mode of operation."
      });
    }

    const { dnsAppConnectionId, directoryUrl, accountEmail, dnsProviderConfig, eabKid, eabHmacKey, dnsResolver } =
      configuration;
    const appConnection = await appConnectionDAL.findById(dnsAppConnectionId);

    if (!appConnection) {
      throw caAppConnectionNotFoundError(
        dnsAppConnectionId,
        ACME_DNS_PROVIDER_APP_CONNECTION_MAP[dnsProviderConfig.provider]
      );
    }

    validateDnsProviderAppConnection(dnsProviderConfig.provider, dnsAppConnectionId, appConnection.app);

    if (dnsProviderConfig.provider === AcmeDnsProvider.GcpCloudDns) {
      validateGcpCloudDnsZone(dnsProviderConfig.hostedZoneId);
    }

    if (dnsProviderConfig.provider === AcmeDnsProvider.Rfc2136) {
      validateRfc2136Zone(dnsProviderConfig.hostedZoneId);
    }

    if (dnsResolver) {
      validateDnsResolver(dnsResolver);
    }

    // validates permission to connect
    await appConnectionService.validateAppConnectionUsageById(
      appConnection.app as AppConnection,
      { connectionId: dnsAppConnectionId, projectId },
      actor
    );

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
            dnsAppConnectionId,
            type: CaType.ACME,
            configuration: {
              directoryUrl,
              accountEmail,
              dnsProvider: dnsProviderConfig.provider,
              hostedZoneId: dnsProviderConfig.hostedZoneId,
              eabKid,
              eabHmacKey,
              dnsResolver
            }
          },
          tx
        );

        return await certificateAuthorityDAL.findByIdWithAssociatedCa(ca.id, tx);
      } catch (error) {
        // @ts-expect-error We're expecting a database error
        // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
        if (error?.error?.code === "23505") {
          throw duplicateCaNameError(name);
        }
        throw error;
      }
    });

    if (!caEntity.externalCa?.id) {
      throw externalCaNotSavedError(name);
    }

    return castDbEntryToAcmeCertificateAuthority(caEntity);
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
    configuration: TUpdateAcmeCertificateAuthorityDTO["configuration"];
    actor: TActorContext;
    name?: string;
  }) => {
    // Validated before the transaction: the connection check decrypts through KMS Core, which takes its own connection.
    if (configuration) {
      const { dnsAppConnectionId, dnsProviderConfig, dnsResolver } = configuration;
      const appConnection = await appConnectionDAL.findById(dnsAppConnectionId);

      if (!appConnection) {
        throw caAppConnectionNotFoundError(
          dnsAppConnectionId,
          ACME_DNS_PROVIDER_APP_CONNECTION_MAP[dnsProviderConfig.provider]
        );
      }

      validateDnsProviderAppConnection(dnsProviderConfig.provider, dnsAppConnectionId, appConnection.app);

      if (dnsProviderConfig.provider === AcmeDnsProvider.GcpCloudDns) {
        validateGcpCloudDnsZone(dnsProviderConfig.hostedZoneId);
      }

      if (dnsProviderConfig.provider === AcmeDnsProvider.Rfc2136) {
        validateRfc2136Zone(dnsProviderConfig.hostedZoneId);
      }

      if (dnsResolver) {
        validateDnsResolver(dnsResolver);
      }

      const ca = await certificateAuthorityDAL.findById(id);

      if (!ca) {
        throw caNotFoundError(id);
      }

      // validates permission to connect
      await appConnectionService.validateAppConnectionUsageById(
        appConnection.app as AppConnection,
        { connectionId: dnsAppConnectionId, projectId: ca.projectId },
        actor
      );
    }

    const updatedCa = await certificateAuthorityDAL.transaction(async (tx) => {
      if (configuration) {
        const { dnsAppConnectionId, directoryUrl, accountEmail, dnsProviderConfig, eabKid, eabHmacKey, dnsResolver } =
          configuration;
        let resolvedEabHmacKey = eabHmacKey;
        if (eabHmacKey === UNCHANGED_CREDENTIAL_SENTINEL || eabHmacKey === undefined) {
          const existingExternalCa = await externalCertificateAuthorityDAL.findOne({ caId: id, type: CaType.ACME }, tx);
          const existingConfig = existingExternalCa?.configuration as DBConfigurationColumn | undefined;
          resolvedEabHmacKey = existingConfig?.eabHmacKey;
        } else if (eabHmacKey === "") {
          resolvedEabHmacKey = undefined;
        }

        await externalCertificateAuthorityDAL.update(
          {
            caId: id,
            type: CaType.ACME
          },
          {
            dnsAppConnectionId,
            configuration: {
              directoryUrl,
              accountEmail,
              dnsProvider: dnsProviderConfig.provider,
              hostedZoneId: dnsProviderConfig.hostedZoneId,
              eabKid,
              eabHmacKey: resolvedEabHmacKey,
              dnsResolver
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

    return castDbEntryToAcmeCertificateAuthority(updatedCa);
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
        [`${TableName.ExternalCertificateAuthority}.type` as "type"]: CaType.ACME
      },
      {},
      permissionFilters
    );

    return cas.map(castDbEntryToAcmeCertificateAuthority);
  };

  const orderSubscriberCertificate = async (subscriberId: string) => {
    const subscriber = await pkiSubscriberDAL.findById(subscriberId);
    if (!subscriber.caId) {
      throw new BadRequestError({ message: "Subscriber does not have a CA" });
    }
    const alg = keyAlgorithmToAlgCfg(CertKeyAlgorithm.RSA_2048);

    const leafKeys = await crypto.nativeCrypto.subtle.generateKey(alg, true, ["sign", "verify"]);
    const skLeafObj = crypto.nativeCrypto.KeyObject.from(leafKeys.privateKey);
    const skLeaf = skLeafObj.export({ format: "pem", type: "pkcs8" }) as string;

    const [, certificateCsr] = await acme.crypto.createCsr(
      {
        altNames: subscriber.subjectAlternativeNames,
        commonName: subscriber.commonName
      },
      skLeaf
    );

    await executeAcmeOrder(
      {
        caId: subscriber.caId,
        subscriberId: subscriber.id,
        commonName: subscriber.commonName,
        altNames: subscriber.subjectAlternativeNames,
        csr: certificateCsr,
        csrPrivateKey: skLeaf,
        keyUsages: subscriber.keyUsages as CertKeyUsage[],
        extendedKeyUsages: subscriber.extendedKeyUsages as CertExtendedKeyUsage[]
      },
      {
        appConnectionDAL,
        certificateAuthorityDAL,
        externalCertificateAuthorityDAL,
        certificateDAL,
        certificateBodyDAL,
        certificateSecretDAL,
        kmsDataKeyService,
        kmsKeyService,
        gatewayConnectionService,
        gatewayRoutingService,
        keyStore,
        oidcIssuerService,
        instanceConfigService
      }
    );
    await triggerAutoSyncForSubscriber(subscriber.id, { pkiSyncDAL, pkiSyncQueue });
  };

  const orderCertificate = async ({
    caId,
    profileId,
    commonName,
    altNames = [],
    csr,
    csrPrivateKey,
    keyUsages,
    extendedKeyUsages,
    ttl,
    signatureAlgorithm,
    keyAlgorithm,
    isRenewal,
    originalCertificateId,
    onProgress,
    isCancelled,
    abortSignal
  }: {
    caId: string;
    profileId?: string;
    commonName: string;
    altNames?: string[];
    csr: CsrBuffer;
    csrPrivateKey: string;
    keyUsages?: CertKeyUsage[];
    extendedKeyUsages?: CertExtendedKeyUsage[];
    ttl?: string;
    signatureAlgorithm?: string;
    keyAlgorithm?: string;
    isRenewal?: boolean;
    originalCertificateId?: string;
    onProgress?: (message: string) => Promise<void> | void;
    isCancelled?: () => Promise<boolean>;
    abortSignal?: AbortSignal;
  }) => {
    return executeAcmeOrder(
      {
        caId,
        profileId,
        subscriberId: undefined,
        commonName,
        altNames,
        csr,
        csrPrivateKey,
        keyUsages,
        extendedKeyUsages,
        ttl,
        signatureAlgorithm,
        keyAlgorithm,
        isRenewal,
        originalCertificateId,
        onProgress,
        isCancelled,
        abortSignal
      },
      {
        appConnectionDAL,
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
        keyStore,
        oidcIssuerService,
        instanceConfigService
      }
    );
  };

  return {
    createCertificateAuthority,
    updateCertificateAuthority,
    listCertificateAuthorities,
    orderSubscriberCertificate,
    orderCertificate
  };
};
