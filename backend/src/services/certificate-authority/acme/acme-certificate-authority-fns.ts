import * as x509 from "@peculiar/x509";
import acme, { CsrBuffer } from "acme-client";
import dns from "dns";
import { Knex } from "knex";
import net from "net";
import RE2 from "re2";
import { z } from "zod";

import { TableName } from "@app/db/schemas";
import type { TActorContext } from "@app/domains/lib/actor-context";
import {
  TConnectionAccessService,
  AppConnectionProvider,
  APP_CONNECTION_NAME_MAP,
  TAwsConnection,
  TAzureDnsConnection,
  TCloudflareConnection,
  TDNSMadeEasyConnection,
  TGcpConnection,
  TPowerDnsConnection,
  TRfc2136Connection,
  TUltraDNSConnection
} from "@app/domains/platform/app-connections/ce/module";
import { TGatewayConnectionService, TGatewayRoutingService } from "@app/domains/platform/gateway/ce/module";
import { TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";
import { TKmsDataKeyService, TKmsKeyService } from "@app/domains/platform/kms-core/ce/module";
import { AcmeErrorType } from "@app/ee/services/pki-acme/pki-acme-errors";
import { TKeyStoreFactory } from "@app/keystore/keystore";
import { keyAlgorithmToAlgCfg } from "@app/lib/certificates/x509-fns";
import { getConfig } from "@app/lib/config/env";
import { crypto } from "@app/lib/crypto/cryptography";
import { delay } from "@app/lib/delay";
import { followCnameChain } from "@app/lib/dns";
import { isDnsNameInZone, normalizeDnsName } from "@app/lib/dns-update";
import { BadRequestError, ConflictError, CryptographyError, GatewayTimeoutError, NotFoundError } from "@app/lib/errors";
import { isBadRequestError } from "@app/lib/errors/guards";
import { isPrivateIp } from "@app/lib/ip/ipRange";
import { ProcessedPermissionRules } from "@app/lib/knex/permission-filter-utils";
import { logger, sanitizeUrlForLog } from "@app/lib/logger";
import { blockLocalAndPrivateIpAddresses, buildSsrfSafeAgent } from "@app/lib/validator";
import { CertSubjectAlternativeNameType } from "@app/services/certificate-common/certificate-constants";
import type { TAltNameEntry } from "@app/services/certificate-common/certificate-constants";
import { certificateNotFoundError } from "@app/services/certificate-common/certificate-errors";
import { toAsciiSans } from "@app/services/certificate-common/certificate-idn-fns";
import { toX509Certificate } from "@app/services/certificate-common/certificate-parse-utils";
import { CertificateRequestCancelledError } from "@app/services/certificate-common/certificate-request-errors";
import { TCertificateProfileDALFactory } from "@app/services/certificate-profile/certificate-profile-dal";
import { TCertificateBodyDALFactory } from "@app/services/certificate/certificate-body-dal";
import { TCertificateDALFactory } from "@app/services/certificate/certificate-dal";
import {
  assertAcmeCertificateNotDeleted,
  extractExternallyIssuedCertificateFields,
  linkRenewedCertificate,
  revocationReasonToCrlCode
} from "@app/services/certificate/certificate-fns";
import { TCertificateSecretDALFactory } from "@app/services/certificate/certificate-secret-dal";
import {
  CertExtendedKeyUsage,
  CertKeyAlgorithm,
  CertKeyUsage,
  CertStatus,
  CrlReason,
  toAltNameMappings
} from "@app/services/certificate/certificate-types";
import { TOidcIssuerServiceFactory } from "@app/services/oidc-issuer/oidc-issuer-service";
import { TPkiSubscriberDALFactory } from "@app/services/pki-subscriber/pki-subscriber-dal";
import { TPkiSyncDALFactory } from "@app/services/pki-sync/pki-sync-dal";
import { TPkiSyncQueueFactory } from "@app/services/pki-sync/pki-sync-queue";
import { triggerAutoSyncForSubscriber } from "@app/services/pki-sync/pki-sync-utils";

import { caAppConnectionNotFoundError } from "../certificate-authority-app-connection-errors";
import { TCertificateAuthorityDALFactory } from "../certificate-authority-dal";
import { CaStatus, CaType } from "../certificate-authority-enums";
import { caNotFoundError, duplicateCaNameError, externalCaNotSavedError } from "../certificate-authority-errors";
import type { TGrantCaCreatorAccess } from "../certificate-authority-types";
import { DNS_TXT_RECORD_PROVIDERS, TDnsZoneLookupDeps } from "../dns-providers/dns-txt-records";
import { route53DeleteRecord, route53UpsertRecord } from "../dns-providers/route53";
import { TExternalCertificateAuthorityDALFactory } from "../external-certificate-authority-dal";
import { getAcmeCancellationSignal, runWithAcmeCancellation } from "./acme-cancellation";
import { AcmeDnsProvider } from "./acme-certificate-authority-enums";
import {
  ACME_ERROR_URN_PREFIX,
  AcmeProblemError,
  AcmeOrderFinalizedError,
  AcmeTransientError,
  isAcmeRateLimitProblemType,
  parseRetryAfterMs,
  runWithAcmeOrderTimeout,
  throwIfAcmeOrderAborted
} from "./acme-certificate-authority-errors";
import { AcmeCertificateAuthorityCredentialsSchema } from "./acme-certificate-authority-schemas";
import {
  TAcmeCertificateAuthority,
  TCreateAcmeCertificateAuthorityDTO,
  TUpdateAcmeCertificateAuthorityDTO
} from "./acme-certificate-authority-types";
import { azureDnsAppendTxtRecord, azureDnsRemoveTxtRecord } from "./dns-providers/azure-dns";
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
  connectionAccessService: Pick<
    TConnectionAccessService,
    "findById" | "reveal" | "saveRefreshedCredentials" | "connectForProject"
  >;
  certificateAuthorityDAL: Pick<
    TCertificateAuthorityDALFactory,
    | "create"
    | "transaction"
    | "findByIdWithAssociatedCa"
    | "updateById"
    | "findWithAssociatedCa"
    | "findById"
    | "primaryNode"
  >;
  externalCertificateAuthorityDAL: Pick<TExternalCertificateAuthorityDALFactory, "create" | "update" | "findOne">;
  certificateDAL: Pick<
    TCertificateDALFactory,
    "create" | "findById" | "findOneLiveFirst" | "transaction" | "updateById"
  >;
  certificateBodyDAL: Pick<TCertificateBodyDALFactory, "create" | "findOne">;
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
  connectionAccessService: Pick<TConnectionAccessService, "findById" | "reveal" | "saveRefreshedCredentials">;
  certificateAuthorityDAL: Pick<TCertificateAuthorityDALFactory, "findByIdWithAssociatedCa" | "primaryNode">;
  externalCertificateAuthorityDAL: Pick<TExternalCertificateAuthorityDALFactory, "update" | "findOne">;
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

export const ACME_DNS_PROVIDER_APP_CONNECTION_MAP: Record<AcmeDnsProvider, AppConnectionProvider> = {
  [AcmeDnsProvider.Route53]: AppConnectionProvider.AWS,
  [AcmeDnsProvider.Cloudflare]: AppConnectionProvider.Cloudflare,
  [AcmeDnsProvider.DNSMadeEasy]: AppConnectionProvider.DNSMadeEasy,
  [AcmeDnsProvider.AzureDNS]: AppConnectionProvider.AzureDNS,
  [AcmeDnsProvider.PowerDns]: AppConnectionProvider.PowerDns,
  [AcmeDnsProvider.GcpCloudDns]: AppConnectionProvider.GCP,
  [AcmeDnsProvider.UltraDNS]: AppConnectionProvider.UltraDNS,
  [AcmeDnsProvider.Rfc2136]: AppConnectionProvider.Rfc2136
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

const toAcmeChallengeName = (identifierValue: string) =>
  `_acme-challenge.${normalizeDnsName(identifierValue.startsWith("*.") ? identifierValue.slice(2) : identifierValue)}`;

// delegatedTo is where a CNAME on the challenge name points. A target inside the configured zone is CNAME delegation,
// so the record is written there. Any other target (a wildcard CNAME to a load balancer, a leftover record) falls back
// to the challenge name itself, where a TXT record overrides a wildcard.
export const getZoneRelativeAcmeChallengeName = (identifierValue: string, zone: string, delegatedTo?: string) => {
  const challengeName = toAcmeChallengeName(identifierValue);
  const normalizedZone = normalizeDnsName(zone);
  const isInZone = (name: string) => name !== normalizedZone && isDnsNameInZone(name, normalizedZone);
  const target = delegatedTo ? normalizeDnsName(delegatedTo) : undefined;
  const owner = target && isInZone(target) ? target : challengeName;
  if (!isInZone(owner)) {
    const identifier = challengeName.slice("_acme-challenge.".length);
    throw new BadRequestError({
      message:
        target && target !== challengeName
          ? `'${challengeName}' points to '${target}', which is not below zone '${normalizedZone}', so its challenge record can't be created there. Point the CNAME at a name below '${normalizedZone}', or order '${identifierValue}' from a certificate authority whose DNS zone contains '${target}'.`
          : `'${identifier}' is not inside zone '${normalizedZone}', so its challenge record can't be created there. Order '${identifierValue}' from a certificate authority whose DNS zone contains it.`
    });
  }
  return owner.slice(0, owner.length - normalizedZone.length - 1);
};

const getDnsMadeEasyZoneName = async (
  connection: TDNSMadeEasyConnection,
  hostedZoneId: string,
  deps: TDnsZoneLookupDeps
) => {
  const zone = await DNS_TXT_RECORD_PROVIDERS[AcmeDnsProvider.DNSMadeEasy].getZone(connection, hostedZoneId, deps);
  if (!zone) {
    throw new BadRequestError({
      message: `DNS Made Easy zone with ID '${hostedZoneId}' not found. Check the zone on the certificate authority.`
    });
  }
  return zone.name;
};

const getAcmeChallengeRecord = async (
  identifierValue: string,
  keyAuthorization: string,
  zoneName: string | undefined
): Promise<{ recordName: string; recordValue: string }> => {
  let recordName: string;
  if (zoneName !== undefined) {
    recordName = getZoneRelativeAcmeChallengeName(
      identifierValue,
      zoneName,
      await resolveAcmeChallengeCname(toAcmeChallengeName(identifierValue))
    );
  } else {
    recordName = await resolveAcmeChallengeCname(`_acme-challenge.${identifierValue}`); // e.g., "_acme-challenge.example.com"
  }

  const recordValue = `"${keyAuthorization}"`; // must be double quoted
  return { recordName, recordValue };
};

const ACME_ALREADY_REVOKED_PROBLEM = `${ACME_ERROR_URN_PREFIX}${AcmeErrorType.AlreadyRevoked}`;
const ACME_BAD_NONCE_PROBLEM = `${ACME_ERROR_URN_PREFIX}${AcmeErrorType.BadNonce}`;
const ACME_RATE_LIMITED_PROBLEM = `${ACME_ERROR_URN_PREFIX}${AcmeErrorType.RateLimited}`;
const MAX_ACME_PROBLEM_TEXT_LENGTH = 500;
const ACME_REVOCATION_TIMEOUT_MS = 30 * 1000;

const toAcmeProblemText = (value: unknown) =>
  typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, MAX_ACME_PROBLEM_TEXT_LENGTH) : undefined;

// The logger redacts by field name only, and acme-client puts the full directory URL in its error messages, so the
// error is logged as its name and message with that URL sanitized, never as the raw error and its stack.
export const toAcmeErrorLogFields = (err: unknown, directoryUrl: string) => {
  const message = err instanceof Error ? err.message : String(err);
  const code = (err as { code?: unknown } | null)?.code;
  return {
    errorName: err instanceof Error ? err.name : typeof err,
    errorMessage: message.split(directoryUrl).join(sanitizeUrlForLog(directoryUrl)),
    directoryUrl: sanitizeUrlForLog(directoryUrl),
    ...(err instanceof AcmeProblemError ? { status: err.status, problemType: err.type } : {}),
    ...(typeof code === "string" ? { code } : {})
  };
};

type TAcmeCredentials = z.infer<typeof AcmeCertificateAuthorityCredentialsSchema>;

const CREDENTIALS_UPDATE_MAX_ATTEMPTS = 3;

class ConfiguredEabHmacKeyChangedError extends Error {}

const acmeCaChangedConcurrentlyError = () =>
  new ConflictError({
    message: "The ACME certificate authority was changed by another request at the same time. Try again."
  });

const decryptAcmeCredentials = async (
  credentials: Buffer,
  kmsDecryptor: (dto: { cipherTextBlob: Buffer }) => Promise<Buffer>
): Promise<TAcmeCredentials> =>
  AcmeCertificateAuthorityCredentialsSchema.parseAsync(
    JSON.parse((await kmsDecryptor({ cipherTextBlob: credentials })).toString("utf8"))
  );

const updateAcmeCredentials = async ({
  externalCertificateAuthorityDAL,
  primaryDb,
  caId,
  stored,
  kmsEncryptor,
  kmsDecryptor,
  change,
  save = async (expected, credentials) =>
    (await externalCertificateAuthorityDAL.update({ caId, type: CaType.ACME, credentials: expected }, { credentials }))
      .length > 0
}: {
  externalCertificateAuthorityDAL: Pick<TExternalCertificateAuthorityDALFactory, "update" | "findOne">;
  primaryDb: Knex;
  caId: string;
  stored: Buffer | null | undefined;
  kmsEncryptor: (dto: { plainText: Buffer }) => Promise<{ cipherTextBlob: Buffer }>;
  kmsDecryptor: (dto: { cipherTextBlob: Buffer }) => Promise<Buffer>;
  change: (current: TAcmeCredentials) => Promise<TAcmeCredentials | null> | TAcmeCredentials | null;
  save?: (expected: Buffer | null, credentials: Buffer | null) => Promise<boolean>;
}): Promise<TAcmeCredentials> => {
  let currentBlob: Buffer | null = stored ?? null;

  for (let attempt = 0; attempt < CREDENTIALS_UPDATE_MAX_ATTEMPTS; attempt += 1) {
    if (attempt > 0) {
      // eslint-disable-next-line no-await-in-loop
      const externalCa = await externalCertificateAuthorityDAL.findOne({ caId, type: CaType.ACME }, primaryDb);
      if (!externalCa) {
        throw caNotFoundError(caId);
      }
      currentBlob = externalCa.credentials ?? null;
    }

    // eslint-disable-next-line no-await-in-loop
    const current = currentBlob ? await decryptAcmeCredentials(currentBlob, kmsDecryptor) : {};
    // eslint-disable-next-line no-await-in-loop
    const next = await change(current);
    if (next === null) return current;

    let credentials: Buffer | null = null;
    if (next === current) credentials = currentBlob;
    else if (next.accountKey || next.eabHmacKey)
      // eslint-disable-next-line no-await-in-loop
      credentials = (await kmsEncryptor({ plainText: Buffer.from(JSON.stringify(next)) })).cipherTextBlob;

    // eslint-disable-next-line no-await-in-loop
    if (await save(currentBlob, credentials)) return next;
  }

  throw acmeCaChangedConcurrentlyError();
};

const createAcmeClient = (acmeCa: TAcmeCertificateAuthority, accountKey: Buffer, eabHmacKey?: string) => {
  const acmeClientOptions: acme.ClientOptions = {
    directoryUrl: acmeCa.configuration.directoryUrl,
    accountKey
  };

  if (acmeCa.configuration.eabKid && eabHmacKey) {
    acmeClientOptions.externalAccountBinding = {
      kid: acmeCa.configuration.eabKid,
      hmacKey: eabHmacKey
    };
  }

  return new acme.Client(acmeClientOptions);
};

const registerSsrfSafeAcmeInterceptor = () =>
  acme.axios.interceptors.request.use(async (config) => {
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

/**
 * The CSR for an ACME order Infisical generates the key for. Subject values are written exactly as
 * given (C as PrintableString, the rest as UTF8String), and SANs keep their types so the CA decides
 * whether it accepts each one. The common name is added as a SAN when no SAN carries it.
 */
export const createAcmeOrderCsr = async ({
  keys,
  signingAlgorithm,
  commonName,
  altNames,
  organization,
  organizationalUnit,
  country,
  state,
  locality
}: {
  keys: CryptoKeyPair;
  signingAlgorithm: Algorithm;
  commonName?: string | null;
  altNames: TAltNameEntry[];
  organization?: string | null;
  organizationalUnit?: string | null;
  country?: string | null;
  state?: string | null;
  locality?: string | null;
}): Promise<string> => {
  const sans = [...altNames];
  if (commonName) {
    // The SANs are already in punycode, so the common name is compared and added in that form.
    const [commonNameSan] = toAsciiSans([
      {
        type: net.isIP(commonName)
          ? CertSubjectAlternativeNameType.IP_ADDRESS
          : CertSubjectAlternativeNameType.DNS_NAME,
        value: commonName
      }
    ]);
    if (!sans.some((san) => san.value === commonNameSan.value)) sans.unshift(commonNameSan);
  }

  const subject: x509.JsonAttributeAndObjectValue[] = [];
  const pushAttribute = (type: string, value: string | null | undefined, isPrintable = false) => {
    if (value) subject.push({ [type]: [isPrintable ? { printableString: value } : { utf8String: value }] });
  };
  pushAttribute("CN", commonName);
  pushAttribute("C", country, true);
  pushAttribute("ST", state);
  pushAttribute("L", locality);
  pushAttribute("O", organization);
  pushAttribute("OU", organizationalUnit);

  const csr = await x509.Pkcs10CertificateRequestGenerator.create({
    keys,
    signingAlgorithm,
    name: new x509.Name(subject),
    extensions: [
      // eslint-disable-next-line no-bitwise
      new x509.KeyUsagesExtension(x509.KeyUsageFlags.digitalSignature | x509.KeyUsageFlags.keyEncipherment),
      new x509.SubjectAlternativeNameExtension(toAltNameMappings(sans))
    ]
  });
  return csr.toString("pem");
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
    connectionAccessService,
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

  const ca = await certificateAuthorityDAL.findByIdWithAssociatedCa(caId, certificateAuthorityDAL.primaryNode());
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

  const credentials = acmeCa.credentials ? await decryptAcmeCredentials(acmeCa.credentials, kmsDecryptor) : {};
  const { accountKey } = credentials.accountKey
    ? credentials
    : await updateAcmeCredentials({
        externalCertificateAuthorityDAL,
        primaryDb: certificateAuthorityDAL.primaryNode(),
        caId: acmeCa.id,
        stored: acmeCa.credentials,
        kmsEncryptor,
        kmsDecryptor,
        change: async (current) =>
          current.accountKey
            ? null
            : {
                ...current,
                accountKey: (await acme.crypto.createPrivateRsaKey()).toString("base64")
              }
      });

  await blockLocalAndPrivateIpAddresses(acmeCa.configuration.directoryUrl);
  const acmeClient = createAcmeClient(
    acmeCa,
    Buffer.from(accountKey as string, "base64"),
    (ca.externalCa.configuration as DBConfigurationColumn).eabHmacKey || credentials.eabHmacKey
  );

  const appConnection = await connectionAccessService.reveal(acmeCa.configuration.dnsAppConnectionId);
  if (!appConnection) {
    throw new NotFoundError({
      message: `App Connection with ID '${acmeCa.configuration.dnsAppConnectionId}' not found`
    });
  }
  const connection = appConnection;

  // DNS Made Easy and Azure DNS name records relative to their zone, so "_acme-challenge.www.example.com" in zone
  // "example.com" is written as "_acme-challenge.www". The DNS Made Easy lookup waits for the first challenge, since
  // acme-client skips the challenge callbacks for authorizations the CA already holds as valid, and is shared after.
  const { provider: dnsProvider, hostedZoneId } = acmeCa.configuration.dnsProviderConfig;
  let dnsMadeEasyZoneName: Promise<string> | undefined;
  const resolveZoneName = async () => {
    if (dnsProvider === AcmeDnsProvider.AzureDNS) return hostedZoneId.substring(hostedZoneId.lastIndexOf("/") + 1);
    if (dnsProvider !== AcmeDnsProvider.DNSMadeEasy) return undefined;
    dnsMadeEasyZoneName ??= getDnsMadeEasyZoneName(connection as TDNSMadeEasyConnection, hostedZoneId, deps);
    return dnsMadeEasyZoneName;
  };
  const challengeRecords = new Map<string, { recordName: string; recordValue: string }>();

  await reportProgress("Submitting order to the certificate authority");

  const ssrfInterceptorId = registerSsrfSafeAcmeInterceptor();
  const orderSignal = getAcmeCancellationSignal();
  let finalizeUrl: string | undefined;
  let finalizeSent = false;
  const transientOrFinalizedError = (message: string, retryAfterMs?: number, isRateLimit = false) =>
    finalizeSent
      ? new AcmeOrderFinalizedError(
          `An error occurred after the order was finalized (${message}), so the certificate may already be issued by the ACME certificate authority. Check the CA before requesting it again.`
        )
      : new AcmeTransientError(message, retryAfterMs, isRateLimit);
  const finalizeRequestInterceptorId = orderSignal
    ? acme.axios.interceptors.request.use((config) => {
        if (getAcmeCancellationSignal() !== orderSignal) return config;
        if (finalizeUrl && config.url === finalizeUrl) finalizeSent = true;
        if (!finalizeUrl) {
          // eslint-disable-next-line no-param-reassign
          (config as typeof config & { retryAttempt?: number }).retryAttempt = Number.MAX_SAFE_INTEGER;
        }
        return config;
      })
    : undefined;
  const transientInterceptorId = orderSignal
    ? acme.axios.interceptors.response.use(
        (response) => {
          if (getAcmeCancellationSignal() !== orderSignal) return response;
          const order = response.data as { finalize?: unknown } | undefined;
          if (typeof order?.finalize === "string") finalizeUrl = order.finalize;
          if (response.status !== 429 && response.status < 500) return response;
          const problem = response.data as { type?: unknown; detail?: unknown } | undefined;
          throw transientOrFinalizedError(
            toAcmeProblemText(problem?.detail) || `HTTP ${response.status}`,
            parseRetryAfterMs(response.headers?.["retry-after"]),
            isAcmeRateLimitProblemType(toAcmeProblemText(problem?.type))
          );
        },
        (error: unknown) => {
          if (
            error instanceof TypeError &&
            getAcmeCancellationSignal() === orderSignal &&
            !orderSignal.aborted &&
            !abortSignal?.aborted
          ) {
            throw transientOrFinalizedError("The certificate authority could not be reached");
          }
          throw error;
        }
      )
    : undefined;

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
        authz.identifier.value,
        keyAuthorization,
        await resolveZoneName()
      );
      // The zone and CNAME lookups can outlast the order's deadline; don't write a record after it.
      throwIfAcmeOrderAborted(abortSignal);
      // Cleanup removes this exact record: resolving the CNAME again could name a different one.
      challengeRecords.set(keyAuthorization, { recordName, recordValue });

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
          await azureDnsAppendTxtRecord(
            connection as TAzureDnsConnection,
            acmeCa.configuration.dnsProviderConfig.hostedZoneId,
            recordName,
            recordValue,
            oidcIssuerService,
            keyStore,
            abortSignal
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
            { connectionAccessService, oidcIssuerService, instanceConfigService },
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

      await reportProgress(`Waiting for DNS records to propagate for ${authz.identifier.value}`);
      await waitForDnsPropagation(
        `_acme-challenge.${authz.identifier.value}`,
        recordValue,
        acmeCa.configuration.dnsResolver
      );
      await reportProgress(`The certificate authority is validating ${authz.identifier.value}`);
    },
    challengeRemoveFn: async (authz, challenge, keyAuthorization) => {
      await reportProgress(`The certificate authority is issuing the certificate for ${authz.identifier.value}`);
      const challengeRecord = challengeRecords.get(keyAuthorization);
      if (!challengeRecord) return;
      const { recordName, recordValue } = challengeRecord;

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
          await azureDnsRemoveTxtRecord(
            connection as TAzureDnsConnection,
            acmeCa.configuration.dnsProviderConfig.hostedZoneId,
            recordName,
            recordValue,
            oidcIssuerService,
            keyStore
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
            { connectionAccessService, oidcIssuerService, instanceConfigService },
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

  const pem = await order.finally(() => {
    acme.axios.interceptors.request.eject(ssrfInterceptorId);
    if (finalizeRequestInterceptorId !== undefined) acme.axios.interceptors.request.eject(finalizeRequestInterceptorId);
    if (transientInterceptorId !== undefined) acme.axios.interceptors.response.eject(transientInterceptorId);
  });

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
  connectionAccessService,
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
    grantCreatorAccess,
    status,
    hasDeleteProtection
  }: {
    hasDeleteProtection?: boolean;
    status: CaStatus;
    name: string;
    projectId: string;
    configuration: TCreateAcmeCertificateAuthorityDTO["configuration"];
    actor: TActorContext;
    grantCreatorAccess: TGrantCaCreatorAccess;
  }) => {
    if (crypto.isFipsModeEnabled()) {
      throw new CryptographyError({
        message: "ACME is currently not supported in FIPS mode of operation."
      });
    }

    const { dnsAppConnectionId, directoryUrl, accountEmail, dnsProviderConfig, eabKid, eabHmacKey, dnsResolver } =
      configuration;
    const appConnection = await connectionAccessService.findById(dnsAppConnectionId);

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
    await connectionAccessService.connectForProject(
      appConnection.app as AppConnectionProvider,
      { connectionId: dnsAppConnectionId, projectId },
      actor
    );

    let credentials: Buffer | undefined;
    if (eabHmacKey) {
      const kmsEncryptor = await kmsKeyService.encryptWithKmsKey({
        kmsId: await kmsDataKeyService.getProjectCertificateKmsKeyId(projectId)
      });
      const { cipherTextBlob } = await kmsEncryptor({
        plainText: Buffer.from(JSON.stringify({ eabHmacKey }))
      });
      credentials = cipherTextBlob;
    }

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
            credentials,
            configuration: {
              directoryUrl,
              accountEmail,
              dnsProvider: dnsProviderConfig.provider,
              hostedZoneId: dnsProviderConfig.hostedZoneId,
              eabKid,
              dnsResolver
            }
          },
          tx
        );

        await grantCreatorAccess(ca.id, tx);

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
    let projectId: string | undefined;
    // Validated before the transaction: the connection check decrypts through KMS Core, which takes its own connection.
    if (configuration) {
      const { dnsAppConnectionId, dnsProviderConfig, dnsResolver } = configuration;
      const appConnection = await connectionAccessService.findById(dnsAppConnectionId);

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
      projectId = ca.projectId;

      // validates permission to connect
      await connectionAccessService.connectForProject(
        appConnection.app as AppConnectionProvider,
        { connectionId: dnsAppConnectionId, projectId: ca.projectId },
        actor
      );
    }

    const saveUpdate = (credentialsWrite?: {
      expected: Buffer | null;
      credentials: Buffer | null;
      expectedEabConfiguration?: { eabKid?: string; eabHmacKey?: string };
    }) =>
      certificateAuthorityDAL.transaction(async (tx) => {
        if (credentialsWrite) {
          const [written] = await externalCertificateAuthorityDAL.update(
            { caId: id, type: CaType.ACME, credentials: credentialsWrite.expected },
            { credentials: credentialsWrite.credentials },
            tx
          );
          if (!written) return undefined;
          const expectedEab = credentialsWrite.expectedEabConfiguration;
          if (expectedEab) {
            const lockedCa = await externalCertificateAuthorityDAL.findOne({ caId: id, type: CaType.ACME }, tx);
            const locked = lockedCa?.configuration as DBConfigurationColumn | undefined;
            if (locked?.eabKid !== expectedEab.eabKid || locked?.eabHmacKey !== expectedEab.eabHmacKey) {
              throw new ConfiguredEabHmacKeyChangedError();
            }
          }
        }

        if (configuration) {
          const { dnsAppConnectionId, directoryUrl, accountEmail, dnsProviderConfig, eabKid, dnsResolver } =
            configuration;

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

    let updatedCa: Awaited<ReturnType<typeof saveUpdate>>;
    const primaryDb = certificateAuthorityDAL.primaryNode();
    const stored = projectId
      ? await externalCertificateAuthorityDAL.findOne({ caId: id, type: CaType.ACME }, primaryDb)
      : undefined;
    const enteredEabHmacKey = configuration?.eabHmacKey;
    const movesConfiguredKey = enteredEabHmacKey === undefined || enteredEabHmacKey === UNCHANGED_CREDENTIAL_SENTINEL;
    const storedConfiguration = stored?.configuration as DBConfigurationColumn | undefined;
    let configuredEabHmacKey = storedConfiguration?.eabHmacKey;
    let credentialAttempts = 0;
    if (projectId) {
      const caProjectId = projectId;
      let kmsId: Promise<string> | undefined;
      const getKmsId = () => {
        kmsId ??= kmsDataKeyService.getProjectCertificateKmsKeyId(caProjectId);
        return kmsId;
      };
      const kmsEncryptor = async (dto: { plainText: Buffer }) =>
        (await kmsKeyService.encryptWithKmsKey({ kmsId: await getKmsId() }))(dto);
      const kmsDecryptor = async (dto: { cipherTextBlob: Buffer }) =>
        (await kmsKeyService.decryptWithKmsKey({ kmsId: await getKmsId() }))(dto);
      await updateAcmeCredentials({
        externalCertificateAuthorityDAL,
        primaryDb,
        caId: id,
        stored: stored?.credentials,
        kmsEncryptor,
        kmsDecryptor,
        change: async (current) => {
          if (!movesConfiguredKey) return { ...current, eabHmacKey: enteredEabHmacKey || undefined };
          if (credentialAttempts > 0) {
            const latest = (await externalCertificateAuthorityDAL.findOne({ caId: id, type: CaType.ACME }, primaryDb))
              ?.configuration as DBConfigurationColumn | undefined;
            if (latest?.eabKid !== storedConfiguration?.eabKid) throw acmeCaChangedConcurrentlyError();
            configuredEabHmacKey = latest?.eabHmacKey;
          }
          credentialAttempts += 1;
          return configuredEabHmacKey ? { ...current, eabHmacKey: configuredEabHmacKey } : current;
        },
        save: async (expected, credentials) => {
          try {
            updatedCa = await saveUpdate({
              expected,
              credentials,
              expectedEabConfiguration: movesConfiguredKey
                ? { eabKid: storedConfiguration?.eabKid, eabHmacKey: configuredEabHmacKey }
                : undefined
            });
          } catch (err) {
            if (err instanceof ConfiguredEabHmacKeyChangedError) return false;
            throw err;
          }
          return Boolean(updatedCa);
        }
      });
    } else {
      updatedCa = await saveUpdate();
    }

    if (!updatedCa?.externalCa?.id) {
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
        connectionAccessService,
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
        connectionAccessService,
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
    if (!ca.externalCa || ca.externalCa.type !== CaType.ACME) {
      throw new BadRequestError({ message: `CA is not an ACME certificate authority [caId=${caId}]` });
    }
    const acmeCa = castDbEntryToAcmeCertificateAuthority(ca);

    const cert = await certificateDAL.findOneLiveFirst({ caId, serialNumber });
    if (!cert) throw certificateNotFoundError({ serialNumber });
    assertAcmeCertificateNotDeleted(cert, acmeCa.name);
    const certBody = await certificateBodyDAL.findOne({ certId: cert.id });
    if (!certBody) {
      throw new BadRequestError({
        message: `Infisical has no stored certificate for serial number '${serialNumber}', so ACME CA '${acmeCa.name}' cannot revoke it. Revoke it directly at the ACME server.`
      });
    }

    const kmsDecryptor = await kmsKeyService.decryptWithKmsKey({
      kmsId: await kmsDataKeyService.getProjectCertificateKmsKeyId(ca.projectId)
    });
    const { accountKey: accountKeyBase64, eabHmacKey } = acmeCa.credentials
      ? await decryptAcmeCredentials(acmeCa.credentials, kmsDecryptor)
      : {};
    if (!accountKeyBase64) {
      throw new BadRequestError({
        message: `ACME CA '${acmeCa.name}' has no account at its ACME server, so it cannot revoke certificate with serial number '${serialNumber}'.`
      });
    }
    const accountKey = Buffer.from(accountKeyBase64, "base64");
    const certificatePem = toX509Certificate(
      await kmsDecryptor({ cipherTextBlob: certBody.encryptedCertificate })
    ).toString("pem");

    // The directory address is checked by the SSRF interceptor, inside the deadline and the error mapping below.
    const acmeClient = createAcmeClient(
      acmeCa,
      accountKey,
      (ca.externalCa.configuration as DBConfigurationColumn).eabHmacKey || eabHmacKey
    );
    const isRateLimited = (err: unknown) =>
      err instanceof AcmeProblemError && (err.status === 429 || err.type === ACME_RATE_LIMITED_PROBLEM);
    const rateLimitedError = () =>
      new BadRequestError({
        message: `ACME CA '${acmeCa.name}' is being rate limited by its ACME server, so it hasn't revoked certificate with serial number '${serialNumber}'. Try again later.`
      });

    try {
      await runWithAcmeOrderTimeout((signal) => {
        // acme-client reports an error response only as formatted text, so an error response to one of this
        // revocation's requests is thrown as a typed error, with its status, on that response's own promise.
        // acme.axios is shared, so this revocation's requests are told apart by the signal runWithAcmeCancellation
        // gives them. badNonce is left to acme-client, which retries it.
        const responseInterceptorId = acme.axios.interceptors.response.use((response) => {
          const problem = response.data as { type?: unknown; detail?: unknown } | undefined;
          const problemType = toAcmeProblemText(problem?.type);
          if (response.status >= 400 && problemType !== ACME_BAD_NONCE_PROBLEM && response.config.signal === signal) {
            throw new AcmeProblemError(response.status, problemType, toAcmeProblemText(problem?.detail));
          }
          return response;
        });
        const ssrfInterceptorId = registerSsrfSafeAcmeInterceptor();

        // The deadline aborts only this revocation's requests, so they settle and the interceptors come off.
        return runWithAcmeCancellation(signal, async () => {
          try {
            // Infisical does not store the account URL, which revokeCert signs with, so it is looked up by the
            // account key.
            await acmeClient.createAccount({ onlyReturnExisting: true });
          } catch (err) {
            logger.warn(
              toAcmeErrorLogFields(err, acmeCa.configuration.directoryUrl),
              `ACME account lookup for revocation failed [caId=${caId}] [serialNumber=${serialNumber}]`
            );
            // The SSRF interceptor refuses a disallowed directory address with a BadRequestError.
            if (isBadRequestError(err)) throw err;
            if (isRateLimited(err)) throw rateLimitedError();
            // Only a 4xx says something about the account or directory; an outage or the deadline says nothing.
            if (err instanceof AcmeProblemError && err.status < 500) {
              throw new BadRequestError({
                message: `ACME CA '${acmeCa.name}' could not find its account at its ACME server, so it cannot revoke certificate with serial number '${serialNumber}'. Check the CA's directory URL and that its account still exists.`
              });
            }
            throw new GatewayTimeoutError({
              message: `ACME CA '${acmeCa.name}' couldn't reach its ACME server to look up its account, so it hasn't revoked certificate with serial number '${serialNumber}'. Try again later.`
            });
          }
          throwIfAcmeOrderAborted(signal);
          await acmeClient.revokeCertificate(certificatePem, {
            reason: revocationReasonToCrlCode(reason) as number
          });
        }).finally(() => {
          acme.axios.interceptors.request.eject(ssrfInterceptorId);
          acme.axios.interceptors.response.eject(responseInterceptorId);
        });
      }, ACME_REVOCATION_TIMEOUT_MS);
    } catch (err) {
      if (isBadRequestError(err) || err instanceof GatewayTimeoutError) throw err;
      if (err instanceof AcmeProblemError && err.type === ACME_ALREADY_REVOKED_PROBLEM) {
        logger.info(
          `ACME certificate already revoked upstream, treating as success [caId=${caId}] [certificateId=${cert.id}] [serialNumber=${serialNumber}]`
        );
        return { alreadyRevoked: true };
      }
      // Only an ACME problem's own text reaches the user; acme-client and transport errors can carry the raw upstream
      // body or internal addresses, so they stay in the log.
      logger.warn(
        toAcmeErrorLogFields(err, acmeCa.configuration.directoryUrl),
        `ACME certificate revocation failed [caId=${caId}] [serialNumber=${serialNumber}]`
      );
      if (isRateLimited(err)) throw rateLimitedError();
      // Only a 4xx is a definite refusal. After a timeout, a lost connection or a 5xx the server may have revoked the
      // certificate, so this must not be a BadRequestError: approved-revocation settlement reads that as a refusal and
      // drops its advice to check the CA. A retry is safe either way, since alreadyRevoked counts as success.
      if (err instanceof AcmeProblemError && err.status < 500) {
        const failure = `ACME CA '${acmeCa.name}' could not revoke certificate with serial number '${serialNumber}' at its ACME server`;
        throw new BadRequestError({
          message: err.type
            ? `${failure}: ${err.detail || `the server returned problem '${err.type}'`}`
            : `${failure}. The server refused it without giving a reason.`
        });
      }
      throw new GatewayTimeoutError({
        message: `ACME CA '${acmeCa.name}' couldn't confirm that its ACME server revoked certificate with serial number '${serialNumber}': the server didn't answer in time or returned a server error. Infisical hasn't marked the certificate as revoked. Try again; if the server did revoke it, the retry records that.`
      });
    }

    logger.info(
      `ACME certificate revocation submitted [caId=${caId}] [certificateId=${cert.id}] [serialNumber=${serialNumber}] [reason=${reason}]`
    );
    return { alreadyRevoked: false };
  };

  return {
    createCertificateAuthority,
    updateCertificateAuthority,
    listCertificateAuthorities,
    orderSubscriberCertificate,
    orderCertificate,
    revokeCertificate
  };
};
