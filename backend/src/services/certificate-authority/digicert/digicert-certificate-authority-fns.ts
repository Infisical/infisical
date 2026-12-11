/* eslint-disable no-await-in-loop */
import * as x509 from "@peculiar/x509";
import { Knex } from "knex";
import RE2 from "re2";

import { TableName } from "@app/db/schemas";
import type { TActorContext } from "@app/domains/lib/actor-context";
import { TKmsDataKeyService, TKmsKeyService } from "@app/domains/platform/kms-core/ce/module";
import { TKeyStoreFactory } from "@app/keystore/keystore";
import { crypto } from "@app/lib/crypto/cryptography";
import { BadRequestError, InternalServerError, NotFoundError } from "@app/lib/errors";
import { ProcessedPermissionRules } from "@app/lib/knex/permission-filter-utils";
import { logger } from "@app/lib/logger";
import { TAppConnectionDALFactory } from "@app/services/app-connection/app-connection-dal";
import { AppConnection } from "@app/services/app-connection/app-connection-enums";
import { TAppConnectionServiceFactory } from "@app/services/app-connection/app-connection-service";
import {
  DIGICERT_CS_PRODUCT_NAME_IDS,
  listDigiCertProducts
} from "@app/services/app-connection/digicert/digicert-connection-fns";
import { TDigiCertConnection } from "@app/services/app-connection/digicert/digicert-connection-types";
import {
  CaOrderOutcomeUnknownError,
  RetryableCaError
} from "@app/services/certificate-common/certificate-request-errors";
import {
  DigiCertExternalMetadataSchema,
  TDigiCertExternalMetadata
} from "@app/services/certificate-common/external-metadata-schemas";
import { TCertificateSyncDALFactory } from "@app/services/certificate-sync/certificate-sync-dal";
import { TCertificateBodyDALFactory } from "@app/services/certificate/certificate-body-dal";
import { TCertificateDALFactory } from "@app/services/certificate/certificate-dal";
import {
  extractExternallyIssuedCertificateFields,
  findEndOfRenewalChain,
  linkRenewedCertificate
} from "@app/services/certificate/certificate-fns";
import { TCertificateSecretDALFactory } from "@app/services/certificate/certificate-secret-dal";
import { CertKeyAlgorithm, CertStatus, CrlReason, TAltNameType } from "@app/services/certificate/certificate-types";
import { TPkiSyncDALFactory } from "@app/services/pki-sync/pki-sync-dal";
import { withPkiSyncFilterLock } from "@app/services/pki-sync/pki-sync-filter-reconcile-fns";
import {
  addRenewedCertificateToInheritedSyncs,
  findApplicationSyncIdsLinkedToCertificate
} from "@app/services/pki-sync/pki-sync-utils";
import { TResourceMetadataDALFactory } from "@app/services/resource-metadata/resource-metadata-dal";
import {
  copyMetadataFromRequestToCertificate,
  inheritMetadataFromReplacedCertificate
} from "@app/services/resource-metadata/resource-metadata-fns";

import { ACME_DNS_PROVIDER_APP_CONNECTION_MAP } from "../acme/acme-certificate-authority-fns";
import { TCertificateAuthorityDALFactory } from "../certificate-authority-dal";
import { CaStatus, CaType } from "../certificate-authority-enums";
import {
  caTlsVerificationError,
  caAppConnectionNotFoundError,
  caNotFoundError,
  duplicateCaNameError,
  externalCaNotSavedError,
  isCaRequestNeverSent
} from "../certificate-authority-errors";
import { createDistinguishedName, keyAlgorithmToAlgCfg } from "../certificate-authority-fns";
import { DNS_TXT_RECORD_PROVIDERS, TDnsZoneLookupDeps } from "../dns-providers/dns-txt-records";
import { TExternalCertificateAuthorityDALFactory } from "../external-certificate-authority-dal";
import {
  DIGICERT_BOUNDED_REQUEST_TIMEOUT_MS,
  createDigiCertApiClient,
  TDigiCertApiClient
} from "./digicert-api-client";
import {
  DIGICERT_FINAL_ISSUED_STATUSES,
  DIGICERT_MAX_CERTIFICATE_VALIDITY_DAYS,
  DigiCertOrderStatus,
  DigiCertPollOutcome,
  DigiCertRevocationRequestStatus,
  DigiCertProductType
} from "./digicert-certificate-authority-enums";
import { DigiCertCaPurpose, DigiCertCertificateRequestMetadataSchema } from "./digicert-certificate-authority-schemas";
import {
  castDbEntryToDigiCertCertificateAuthority,
  extractLeafAndChain,
  getDigiCertClientCredentials
} from "./digicert-certificate-authority-shared";
import {
  TCreateDigiCertCertificateAuthorityDTO,
  TDigiCertCertificateAuthority,
  TDigiCertCertificateRequestMetadata,
  TDigiCertDnsZone,
  TPlaceOrderResponse,
  TReissueOrderRequest,
  TUpdateDigiCertCertificateAuthorityDTO
} from "./digicert-certificate-authority-types";
import { digiCertCodeSigningFns } from "./digicert-code-signing-fns";

export { castDbEntryToDigiCertCertificateAuthority, getDigiCertClientCredentials };

type TDigiCertCertificateAuthorityFnsDeps = Omit<TDnsZoneLookupDeps, "appConnectionDAL" | "kmsDataKeyService"> & {
  appConnectionDAL: Pick<TAppConnectionDALFactory, "findById" | "update" | "findExistingIdsForKeyShare">;
  appConnectionService: Pick<TAppConnectionServiceFactory, "validateAppConnectionUsageById">;
  certificateAuthorityDAL: Pick<
    TCertificateAuthorityDALFactory,
    "create" | "transaction" | "findByIdWithAssociatedCa" | "updateById" | "findWithAssociatedCa" | "findById"
  >;
  externalCertificateAuthorityDAL: Pick<
    TExternalCertificateAuthorityDALFactory,
    "create" | "update" | "findDigiCertConfigurationForUpdate"
  >;
  certificateDAL: Pick<
    TCertificateDALFactory,
    | "create"
    | "findById"
    | "findByIdForUpdate"
    | "findCertificatesMatchingSyncFilters"
    | "transaction"
    | "updateById"
    | "findOneLiveFirst"
  >;
  certificateBodyDAL: Pick<TCertificateBodyDALFactory, "create" | "findOne">;
  certificateSecretDAL: Pick<TCertificateSecretDALFactory, "create">;
  certificateSyncDAL: Pick<
    TCertificateSyncDALFactory,
    | "findPkiSyncIdsByCertificateId"
    | "addCertificates"
    | "findByPkiSyncAndCertificate"
    | "updateSyncMetadata"
    | "clearSyncMetadataFlag"
  >;
  pkiSyncDAL: Pick<TPkiSyncDALFactory, "find" | "primaryNode">;
  resourceMetadataDAL: Pick<TResourceMetadataDALFactory, "find" | "insertMany">;
  keyStore: Pick<TKeyStoreFactory, "acquireLock">;
  kmsDataKeyService: TKmsDataKeyService;
  kmsKeyService: TKmsKeyService;
};

class DigiCertAttachSkippedError extends Error {}

const withSortedPkiSyncFilterLocks = async <T>(
  keyStore: Pick<TKeyStoreFactory, "acquireLock">,
  syncIds: string[],
  run: () => Promise<T>
): Promise<T> => {
  const uniqueSortedIds = [...new Set(syncIds)].sort();
  const runNested = (index: number): Promise<T> => {
    if (index >= uniqueSortedIds.length) return run();
    return withPkiSyncFilterLock(keyStore, uniqueSortedIds[index], () => runNested(index + 1));
  };
  return runNested(0);
};

export type TDigiCertBeforeOrderHook = (order: {
  digicertCa: TDigiCertCertificateAuthority;
  client: TDigiCertApiClient;
  dnsNames: string[];
}) => Promise<void>;

const assertPurposeMatchesProduct = (purpose: DigiCertCaPurpose | undefined, productNameId: string): void => {
  const effectivePurpose = purpose ?? DigiCertCaPurpose.Ssl;
  const isCsProduct = DIGICERT_CS_PRODUCT_NAME_IDS.has(productNameId);
  if (effectivePurpose === DigiCertCaPurpose.CodeSigning && !isCsProduct) {
    throw new BadRequestError({
      message: `Product '${productNameId}' is not a code-signing product. Pick one of: ${[...DIGICERT_CS_PRODUCT_NAME_IDS].join(", ")}`
    });
  }
  if (effectivePurpose === DigiCertCaPurpose.Ssl && isCsProduct) {
    throw new BadRequestError({
      message: `Product '${productNameId}' is a code-signing product but this CA is configured for SSL`
    });
  }
};

const assertDnsZonesAllowedForPurpose = (
  purpose: DigiCertCaPurpose | undefined,
  dnsZones: { hostedZoneId: string }[] | undefined
): void => {
  if (purpose === DigiCertCaPurpose.CodeSigning && dnsZones?.length) {
    throw new BadRequestError({
      message:
        "DNS zones can only be linked to an SSL DigiCert certificate authority. Remove the DNS zones to use code signing."
    });
  }
};

const assertTlsProductForDnsZones = async (digicertConnection: TDigiCertConnection, productNameId: string) => {
  let products: Awaited<ReturnType<typeof listDigiCertProducts>>;
  try {
    products = await listDigiCertProducts(digicertConnection);
  } catch (error) {
    logger.warn(
      `DigiCert product list unavailable, saving DNS zones without checking the product type [productNameId=${productNameId}]: ${(error as Error)?.message}`
    );
    return;
  }
  const product = products.find(({ nameId }) => nameId === productNameId);
  if (product && product.type !== DigiCertProductType.Ssl) {
    throw new BadRequestError({
      message: `DNS zones can only be linked to a DigiCert certificate authority that issues TLS certificates, and product '${productNameId}' isn't a TLS product. Remove the DNS zones or pick a TLS product.`
    });
  }
};

const TTL_RE2 = new RE2("^(\\d+)([dhm])$");
const parseTtlToDays = (ttl: string): number => {
  const match = ttl.match(TTL_RE2);
  if (!match) {
    throw new BadRequestError({ message: `Invalid TTL format: ${ttl}` });
  }
  const [, value, unit] = match;
  const num = Number.parseInt(value, 10);
  if (!Number.isFinite(num) || num <= 0) {
    throw new BadRequestError({ message: `Invalid TTL value: ${ttl}` });
  }
  switch (unit) {
    case "d":
      return num;
    case "h":
      return Math.max(1, Math.ceil(num / 24));
    case "m":
      return Math.max(1, Math.ceil(num / (24 * 60)));
    default:
      throw new BadRequestError({ message: `Invalid TTL unit: ${unit}` });
  }
};

export const DigiCertCertificateAuthorityFns = ({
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
  gatewayV2Service,
  gatewayPoolService
}: TDigiCertCertificateAuthorityFnsDeps) => {
  const dnsZoneLookupDeps: TDnsZoneLookupDeps = {
    appConnectionDAL,
    kmsDataKeyService,
    instanceConfigService,
    oidcIssuerService,
    gatewayV2Service,
    gatewayPoolService
  };

  const $resolveDnsZones = async ({
    dnsZones,
    projectId,
    actor
  }: {
    dnsZones: TCreateDigiCertCertificateAuthorityDTO["configuration"]["dnsZones"];
    projectId: string;
    actor: TActorContext;
  }) => {
    if (!dnsZones) return undefined;

    const resolvedZones: TDigiCertDnsZone[] = await Promise.all(
      dnsZones.map(async (zone) => {
        const connection = await appConnectionService.validateAppConnectionUsageById(
          ACME_DNS_PROVIDER_APP_CONNECTION_MAP[zone.provider],
          { connectionId: zone.appConnectionId, projectId },
          actor
        );

        let dnsZone: { id: string; name: string } | undefined;
        try {
          dnsZone = await DNS_TXT_RECORD_PROVIDERS[zone.provider].getZone(
            connection,
            zone.hostedZoneId,
            dnsZoneLookupDeps
          );
        } catch (error) {
          throw new BadRequestError({
            message: `App connection with ID '${zone.appConnectionId}' couldn't use DNS zone '${zone.hostedZoneId}': ${(error as Error)?.message ?? "Unknown error"}`
          });
        }
        if (!dnsZone) {
          throw new BadRequestError({
            message: `DNS zone '${zone.hostedZoneId}' wasn't found through App connection with ID '${zone.appConnectionId}'. Check the zone ID and that the connection can see the zone.`
          });
        }

        return {
          provider: zone.provider,
          appConnectionId: connection.id,
          hostedZoneId: dnsZone.id,
          zoneName: dnsZone.name
        };
      })
    );

    const duplicateZone = resolvedZones.find(
      ({ zoneName }, index) => resolvedZones.findIndex((zone) => zone.zoneName === zoneName) !== index
    );
    if (duplicateZone) {
      throw new BadRequestError({
        message: `DNS zone '${duplicateZone.zoneName}' is linked more than once. Link each zone once.`
      });
    }

    return resolvedZones;
  };

  const $lockDnsZoneConnections = async (dnsZones: TDigiCertDnsZone[] | undefined, tx: Knex) => {
    if (!dnsZones?.length) return;
    const appConnectionIds = [...new Set(dnsZones.map(({ appConnectionId }) => appConnectionId))].sort();
    const lockedConnectionIds = await appConnectionDAL.findExistingIdsForKeyShare(appConnectionIds, tx);
    const deletedAppConnectionId = appConnectionIds.find((id) => !lockedConnectionIds.includes(id));
    if (deletedAppConnectionId) {
      throw new NotFoundError({
        message: `App connection with ID '${deletedAppConnectionId}' was deleted while the certificate authority was being saved. Link the DNS zone with an existing connection.`
      });
    }
  };

  const $assertCanUseStoredDnsZoneConnections = async (
    dnsZones: TDigiCertDnsZone[],
    projectId: string,
    actor: TActorContext
  ) => {
    const connectionsToCheck = new Map(
      dnsZones.map(({ appConnectionId, provider }) => [appConnectionId, ACME_DNS_PROVIDER_APP_CONNECTION_MAP[provider]])
    );
    await Promise.all(
      [...connectionsToCheck].map(([appConnectionId, app]) =>
        appConnectionService.validateAppConnectionUsageById(app, { connectionId: appConnectionId, projectId }, actor)
      )
    );
  };

  const codeSigningFns = digiCertCodeSigningFns({
    appConnectionDAL,
    certificateAuthorityDAL,
    certificateDAL,
    certificateBodyDAL,
    kmsDataKeyService,
    kmsKeyService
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
    configuration: TCreateDigiCertCertificateAuthorityDTO["configuration"];
    actor: TActorContext;
  }) => {
    const { appConnectionId, organizationId, productNameId, purpose, verifiedContact, dnsZones } = configuration;

    const appConnection = await appConnectionDAL.findById(appConnectionId);
    if (!appConnection) {
      throw caAppConnectionNotFoundError(appConnectionId, AppConnection.DigiCert);
    }
    if (appConnection.app !== AppConnection.DigiCert) {
      throw new BadRequestError({
        message: `App connection with ID '${appConnectionId}' is not a DigiCert connection`
      });
    }

    const digicertConnection = await appConnectionService.validateAppConnectionUsageById(
      appConnection.app as AppConnection,
      { connectionId: appConnectionId, projectId },
      actor
    );

    assertPurposeMatchesProduct(purpose, productNameId);
    assertDnsZonesAllowedForPurpose(purpose, dnsZones);
    if (dnsZones?.length) {
      await assertTlsProductForDnsZones(digicertConnection as TDigiCertConnection, productNameId);
    }

    if (purpose === DigiCertCaPurpose.CodeSigning) {
      await codeSigningFns.assertCsOrgValidatedOrContactProvided({
        appConnectionId,
        organizationId,
        productNameId,
        verifiedContact
      });
    }

    const resolvedDnsZones = await $resolveDnsZones({ dnsZones, projectId, actor });

    const caEntity = await certificateAuthorityDAL.transaction(async (tx) => {
      await $lockDnsZoneConnections(resolvedDnsZones, tx);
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
            type: CaType.DIGICERT,
            configuration: {
              organizationId,
              productNameId,
              purpose: purpose ?? DigiCertCaPurpose.Ssl,
              ...(verifiedContact ? { verifiedContact } : {}),
              ...(resolvedDnsZones ? { dnsZones: resolvedDnsZones } : {})
            }
          },
          tx
        );

        return await certificateAuthorityDAL.findByIdWithAssociatedCa(ca.id, tx);
      } catch (error) {
        // 23505 = unique_violation — same CA name in the same project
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

    return castDbEntryToDigiCertCertificateAuthority(caEntity);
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
    configuration?: TUpdateDigiCertCertificateAuthorityDTO["configuration"];
    actor: TActorContext;
    name?: string;
  }) => {
    let dnsZonesToStore: TDigiCertDnsZone[] | undefined;
    let accountSwitchCheckedConnectionIds: string[] | undefined;
    let hasCheckedTlsProduct = false;
    if (configuration) {
      const { appConnectionId, organizationId, productNameId, purpose, verifiedContact, dnsZones } = configuration;
      const appConnection = await appConnectionDAL.findById(appConnectionId);
      if (!appConnection) {
        throw caAppConnectionNotFoundError(appConnectionId, AppConnection.DigiCert);
      }
      if (appConnection.app !== AppConnection.DigiCert) {
        throw new BadRequestError({
          message: `App connection with ID '${appConnectionId}' is not a DigiCert connection`
        });
      }

      const caEntity = await certificateAuthorityDAL.findByIdWithAssociatedCa(id);
      if (!caEntity) {
        throw caNotFoundError(id);
      }
      const ca = castDbEntryToDigiCertCertificateAuthority(caEntity);

      const digicertConnection = await appConnectionService.validateAppConnectionUsageById(
        appConnection.app as AppConnection,
        { connectionId: appConnectionId, projectId: ca.projectId },
        actor
      );

      assertPurposeMatchesProduct(purpose, productNameId);
      assertDnsZonesAllowedForPurpose(purpose, dnsZones);
      const keepsStoredDnsZones =
        !dnsZones &&
        (purpose ?? DigiCertCaPurpose.Ssl) === DigiCertCaPurpose.Ssl &&
        Boolean(ca.configuration.dnsZones?.length);
      hasCheckedTlsProduct = Boolean(dnsZones?.length || keepsStoredDnsZones);
      if (hasCheckedTlsProduct) {
        await assertTlsProductForDnsZones(digicertConnection as TDigiCertConnection, productNameId);
      }

      if (purpose === DigiCertCaPurpose.CodeSigning) {
        await codeSigningFns.assertCsOrgValidatedOrContactProvided({
          appConnectionId,
          organizationId,
          productNameId,
          verifiedContact
        });
      }

      const changesDigiCertAccount =
        appConnection.id !== ca.configuration.appConnectionId || organizationId !== ca.configuration.organizationId;
      if (changesDigiCertAccount && !dnsZones && (purpose ?? DigiCertCaPurpose.Ssl) === DigiCertCaPurpose.Ssl) {
        await $assertCanUseStoredDnsZoneConnections(ca.configuration.dnsZones ?? [], ca.projectId, actor);
        accountSwitchCheckedConnectionIds = (ca.configuration.dnsZones ?? []).map(
          ({ appConnectionId: zoneConnectionId }) => zoneConnectionId
        );
      }

      dnsZonesToStore = await $resolveDnsZones({ dnsZones, projectId: ca.projectId, actor });
    }

    const updatedCa = await certificateAuthorityDAL.transaction(async (tx) => {
      if (configuration) {
        await $lockDnsZoneConnections(dnsZonesToStore, tx);
        const { appConnectionId, organizationId, productNameId, purpose, verifiedContact } = configuration;
        if (!dnsZonesToStore && (purpose ?? DigiCertCaPurpose.Ssl) === DigiCertCaPurpose.Ssl) {
          const lockedConfiguration = await externalCertificateAuthorityDAL.findDigiCertConfigurationForUpdate(id, tx);
          dnsZonesToStore = lockedConfiguration?.dnsZones;
          const switchesLockedAccount =
            appConnectionId.toLowerCase() !== lockedConfiguration?.appConnectionId?.toLowerCase() ||
            organizationId !== lockedConfiguration?.organizationId;
          const checkedConnectionIds = accountSwitchCheckedConnectionIds ?? [];
          const hasUncheckedZoneConnection = Boolean(
            dnsZonesToStore?.some(
              ({ appConnectionId: zoneConnectionId }) => !checkedConnectionIds.includes(zoneConnectionId)
            )
          );
          if (
            (switchesLockedAccount && hasUncheckedZoneConnection) ||
            (!hasCheckedTlsProduct && Boolean(dnsZonesToStore?.length))
          ) {
            throw new BadRequestError({
              message:
                "The DNS zones on this certificate authority changed while it was being saved. Reload it and save again."
            });
          }
        }
        await externalCertificateAuthorityDAL.update(
          {
            caId: id,
            type: CaType.DIGICERT
          },
          {
            appConnectionId,
            configuration: {
              organizationId,
              productNameId,
              purpose: purpose ?? DigiCertCaPurpose.Ssl,
              ...(verifiedContact ? { verifiedContact } : {}),
              ...(dnsZonesToStore ? { dnsZones: dnsZonesToStore } : {})
            }
          },
          tx
        );
      }

      if (name || status || hasDeleteProtection !== undefined) {
        await certificateAuthorityDAL.updateById(id, { name, status, hasDeleteProtection }, tx);
      }

      return certificateAuthorityDAL.findByIdWithAssociatedCa(id, tx);
    });

    if (!updatedCa.externalCa?.id) {
      throw new BadRequestError({ message: "Failed to update external certificate authority" });
    }

    return castDbEntryToDigiCertCertificateAuthority(updatedCa);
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
        [`${TableName.ExternalCertificateAuthority}.type` as "type"]: CaType.DIGICERT
      },
      {},
      permissionFilters
    );

    return cas.map(castDbEntryToDigiCertCertificateAuthority);
  };

  const $getActiveDigiCertCa = async (caId: string, clientOptions?: { requestTimeoutMs?: number }) => {
    const ca = await certificateAuthorityDAL.findByIdWithAssociatedCa(caId);
    if (!ca.externalCa || ca.externalCa.type !== CaType.DIGICERT) {
      throw new BadRequestError({ message: "CA is not a DigiCert certificate authority" });
    }

    const digicertCa = castDbEntryToDigiCertCertificateAuthority(ca);
    if (digicertCa.status !== CaStatus.ACTIVE) {
      throw new BadRequestError({ message: `DigiCert CA is disabled [caId=${caId}]` });
    }

    const { apiKey, baseUrl } = await getDigiCertClientCredentials(
      digicertCa.configuration.appConnectionId,
      appConnectionDAL,
      kmsDataKeyService
    );

    return { digicertCa, client: createDigiCertApiClient(apiKey, baseUrl, clientOptions) };
  };

  const $getOrderForCa = async (
    client: TDigiCertApiClient,
    configuration: Pick<TDigiCertCertificateAuthority["configuration"], "organizationId" | "productNameId">,
    orderId: number
  ) => {
    const order = await client.getOrder(orderId);
    if (
      order.organization?.id !== configuration.organizationId ||
      order.product?.name_id !== configuration.productNameId
    ) {
      throw new BadRequestError({
        message: `DigiCert order ${orderId} belongs to a different DigiCert organization or product than this certificate authority.`
      });
    }
    return order;
  };

  const $getCertificateLeaf = async (client: TDigiCertApiClient, digicertCertificateId: number) => {
    const pem = await client.downloadCertificatePem(digicertCertificateId);
    const { leaf } = extractLeafAndChain(pem);
    return new x509.X509Certificate(leaf);
  };

  const $getStoredCertificate = async (certificate: { id: string; projectId: string }) => {
    const certificateBody = await certificateBodyDAL.findOne({ certId: certificate.id });
    if (!certificateBody) return null;
    const kmsId = await kmsDataKeyService.getProjectCertificateKmsKeyId(certificate.projectId);
    const kmsDecryptor = await kmsKeyService.decryptWithKmsKey({ kmsId });
    const decrypted = await kmsDecryptor({ cipherTextBlob: certificateBody.encryptedCertificate });
    const decryptedText = decrypted.toString("utf8");
    return new x509.X509Certificate(
      decryptedText.includes("-----BEGIN CERTIFICATE-----") ? decryptedText : new Uint8Array(decrypted)
    );
  };

  const $getCertificateSerialNumber = async (client: TDigiCertApiClient, digicertCertificateId: number) =>
    (await $getCertificateLeaf(client, digicertCertificateId)).serialNumber.toLowerCase();

  const $buildCertificatePayload = async ({
    caId,
    commonName,
    altNames,
    signatureAlgorithm,
    keyAlgorithm,
    csr
  }: {
    caId: string;
    commonName: string;
    altNames: string[];
    signatureAlgorithm?: string;
    keyAlgorithm: CertKeyAlgorithm;
    csr?: string;
  }) => {
    const effectiveCommonName = commonName?.trim() || altNames.find((value) => value.trim().length > 0)?.trim() || "";
    if (!effectiveCommonName) {
      throw new BadRequestError({
        message: `DigiCert requires a common name or at least one DNS SAN [caId=${caId}]`
      });
    }

    let csrPem = csr?.trim();
    let privateKeyPem = "";

    if (!csrPem) {
      const alg = keyAlgorithmToAlgCfg(keyAlgorithm);
      const leafKeys = await crypto.nativeCrypto.subtle.generateKey(alg, true, ["sign", "verify"]);
      const skLeafObj = crypto.nativeCrypto.KeyObject.from(leafKeys.privateKey);
      privateKeyPem = skLeafObj.export({ format: "pem", type: "pkcs8" }) as string;

      const csrObj = await x509.Pkcs10CertificateRequestGenerator.create({
        name: createDistinguishedName({ commonName: effectiveCommonName }),
        keys: leafKeys,
        signingAlgorithm: alg,
        ...(altNames.length > 0 && {
          extensions: [
            new x509.SubjectAlternativeNameExtension(
              altNames.map((value) => ({ type: "dns" as TAltNameType, value })),
              false
            )
          ]
        })
      });
      csrPem = csrObj.toString("pem");
    }

    const extraSans = altNames.filter((value) => value.toLowerCase() !== effectiveCommonName.toLowerCase());

    const normalizedSignature = signatureAlgorithm?.toLowerCase() ?? "";
    let signatureHash: "sha256" | "sha384" | "sha512" = "sha256";
    if (normalizedSignature.includes("sha512")) signatureHash = "sha512";
    else if (normalizedSignature.includes("sha384")) signatureHash = "sha384";

    return {
      certificate: {
        common_name: effectiveCommonName,
        ...(extraSans.length > 0 ? { dns_names: extraSans } : {}),
        csr: csrPem,
        signature_hash: signatureHash
      },
      privateKeyPem
    };
  };

  const orderCertificate = async ({
    caId,
    commonName,
    altNames = [],
    signatureAlgorithm,
    keyAlgorithm = CertKeyAlgorithm.RSA_2048,
    csr,
    ttl,
    renewalOfOrderId,
    onBeforeOrder
  }: {
    caId: string;
    commonName: string;
    altNames?: string[];
    signatureAlgorithm?: string;
    keyAlgorithm?: CertKeyAlgorithm;
    csr?: string;
    ttl: string;
    renewalOfOrderId?: number;
    onBeforeOrder?: TDigiCertBeforeOrderHook;
  }): Promise<{
    metadata: TDigiCertCertificateRequestMetadata;
    privateKey: string;
    immediateCertificateId?: number;
    orderId: number;
  }> => {
    const { digicertCa, client } = await $getActiveDigiCertCa(caId);
    const { productNameId } = digicertCa.configuration;

    const { certificate, privateKeyPem } = await $buildCertificatePayload({
      caId,
      commonName,
      altNames,
      signatureAlgorithm,
      keyAlgorithm,
      csr
    });

    const validityDays = parseTtlToDays(ttl);

    await onBeforeOrder?.({
      digicertCa,
      client,
      dnsNames: [certificate.common_name, ...(certificate.dns_names ?? [])]
    });

    const baseOrderPayload = {
      certificate,
      organization: { id: digicertCa.configuration.organizationId },
      order_validity: { days: validityDays },
      dcv_method: "dns-txt-token" as const,
      skip_approval: true
    };

    const renewalIneligibleCodes = [
      "order_not_eligible_for_renewal",
      "order_renewed_already",
      "order_not_renewable",
      "renewal_window_closed",
      "cannot_renew_expired_order",
      "product_not_eligible_for_renewal"
    ];
    const toOrderPlacementError = (error: unknown) => {
      if (isCaRequestNeverSent(error)) return new RetryableCaError((error as Error).message);
      if (error instanceof InternalServerError && (error as InternalServerError & { status?: number }).status === 429) {
        return new RetryableCaError(error.message);
      }
      const tlsError = caTlsVerificationError("DigiCert CertCentral", error);
      if (tlsError) return tlsError;
      if (error instanceof InternalServerError) {
        return new CaOrderOutcomeUnknownError(
          `${error.message}. The order may exist in DigiCert CertCentral: check there before requesting the certificate again.`
        );
      }
      return error;
    };
    let orderResponse: TPlaceOrderResponse;
    try {
      orderResponse = await client.placeOrder<TPlaceOrderResponse>(productNameId, {
        ...baseOrderPayload,
        ...(renewalOfOrderId ? { renewal_of_order_id: renewalOfOrderId } : {})
      });
    } catch (err) {
      const message = (err as Error)?.message ?? "";
      const isRenewalIneligible =
        renewalOfOrderId !== undefined && renewalIneligibleCodes.some((code) => message.includes(code));
      if (isRenewalIneligible) {
        logger.warn(
          `DigiCert rejected renewal linkage (renewal_of_order_id=${renewalOfOrderId}) as not eligible; retrying as a fresh order [caId=${caId}]`
        );
        orderResponse = await client
          .placeOrder<TPlaceOrderResponse>(productNameId, baseOrderPayload)
          .catch((retryError: unknown) => {
            throw toOrderPlacementError(retryError);
          });
      } else {
        throw toOrderPlacementError(err);
      }
    }

    return {
      metadata: {
        digicert: {
          orderId: orderResponse.id,
          certificateId: orderResponse.certificate_id,
          productNameId,
          organizationId: digicertCa.configuration.organizationId,
          orderPlacedAt: new Date().toISOString()
        }
      },
      privateKey: privateKeyPem,
      immediateCertificateId: orderResponse.certificate_id,
      orderId: orderResponse.id
    };
  };

  const reissueCertificate = async ({
    caId,
    orderId,
    commonName,
    altNames = [],
    signatureAlgorithm,
    keyAlgorithm = CertKeyAlgorithm.RSA_2048,
    csr,
    ttl,
    originalCertificateId,
    onBeforeOrder,
    onBeforeSubmit
  }: {
    caId: string;
    orderId: number;
    ttl: string;
    originalCertificateId: string;
    onBeforeOrder?: TDigiCertBeforeOrderHook;
    onBeforeSubmit?: (prepared: { metadata: TDigiCertCertificateRequestMetadata; privateKey: string }) => Promise<void>;
    commonName: string;
    altNames?: string[];
    signatureAlgorithm?: string;
    keyAlgorithm?: CertKeyAlgorithm;
    csr?: string;
  }): Promise<{
    metadata: TDigiCertCertificateRequestMetadata;
    privateKey: string;
    immediateCertificateId?: number;
    orderId: number;
  }> => {
    const { digicertCa, client } = await $getActiveDigiCertCa(caId);
    const { productNameId, organizationId } = digicertCa.configuration;

    const order = await $getOrderForCa(client, digicertCa.configuration, orderId);
    const orderStatus = order.status?.toLowerCase();
    if (orderStatus === DigiCertOrderStatus.ReissuePending) {
      throw new BadRequestError({
        message: `DigiCert order ${orderId} already has a reissue in progress. Finish or cancel it in DigiCert CertCentral.`
      });
    }
    if (orderStatus !== DigiCertOrderStatus.Issued || !order.certificate?.id) {
      throw new BadRequestError({
        message: `DigiCert order ${orderId} can't be reissued because its status in DigiCert is "${order.status ?? "unknown"}". Only issued orders can be reissued.`
      });
    }
    const previousCertificateId = order.certificate.id;

    const originalCertificate = await certificateDAL.findById(originalCertificateId);
    if (!originalCertificate) {
      throw new NotFoundError({ message: `Certificate not found [certificateId=${originalCertificateId}]` });
    }
    const originalMetadata = DigiCertExternalMetadataSchema.safeParse(originalCertificate.externalMetadata);
    const storedCertificateId = originalMetadata.success ? originalMetadata.data.certificateId : undefined;
    if (storedCertificateId && storedCertificateId !== previousCertificateId) {
      throw new BadRequestError({
        message: `This certificate is no longer the current one on DigiCert order ${orderId}, so it can't be reissued. Reissue the order's current certificate instead.`
      });
    }
    const [currentOrderCertificate, storedCertificate] = await Promise.all([
      $getCertificateLeaf(client, previousCertificateId),
      $getStoredCertificate(originalCertificate)
    ]);
    if (!storedCertificate || !currentOrderCertificate.equal(storedCertificate)) {
      throw new BadRequestError({
        message: storedCertificateId
          ? `This certificate doesn't match the one DigiCert issued on order ${orderId}, so it can't be reissued.`
          : `This certificate is no longer the current one on DigiCert order ${orderId}, so it can't be reissued. Reissue the order's current certificate instead.`
      });
    }
    if (originalMetadata.success && !storedCertificateId) {
      await certificateDAL.updateById(originalCertificate.id, {
        externalMetadata: { ...originalMetadata.data, certificateId: previousCertificateId }
      });
    }

    const { certificate, privateKeyPem } = await $buildCertificatePayload({
      caId,
      commonName,
      altNames,
      signatureAlgorithm,
      keyAlgorithm,
      csr
    });

    const reissuePayload: TReissueOrderRequest = {
      certificate: {
        ...certificate,
        cert_validity: { days: Math.min(parseTtlToDays(ttl), DIGICERT_MAX_CERTIFICATE_VALIDITY_DAYS) }
      },
      dcv_method: "dns-txt-token",
      skip_approval: true
    };
    const metadata: TDigiCertCertificateRequestMetadata = {
      digicert: {
        orderId,
        productNameId,
        organizationId,
        orderPlacedAt: new Date().toISOString(),
        previousCertificateId
      }
    };
    if (onBeforeOrder && digicertCa.configuration.dnsZones?.length) {
      await onBeforeOrder({
        digicertCa,
        client,
        dnsNames: [certificate.common_name, ...(certificate.dns_names ?? [])]
      });
      const orderAfterValidation = await $getOrderForCa(client, digicertCa.configuration, orderId);
      if (
        orderAfterValidation.status?.toLowerCase() !== DigiCertOrderStatus.Issued ||
        orderAfterValidation.certificate?.id !== previousCertificateId
      ) {
        throw new BadRequestError({
          message: `DigiCert order ${orderId} changed while its domains were being validated, so it wasn't reissued. Check the order's current certificate in DigiCert CertCentral.`
        });
      }
    }
    await onBeforeSubmit?.({ metadata, privateKey: privateKeyPem });

    const reissueResponse = await client.reissueOrder(orderId, reissuePayload);
    const immediateCertificateId =
      reissueResponse.certificate_id && reissueResponse.certificate_id !== previousCertificateId
        ? reissueResponse.certificate_id
        : undefined;

    return {
      metadata: { digicert: { ...metadata.digicert, certificateId: immediateCertificateId } },
      privateKey: privateKeyPem,
      immediateCertificateId,
      orderId
    };
  };

  const cancelReissue = async ({
    caId,
    orderId,
    requestTimeoutMs
  }: {
    caId: string;
    orderId: number;
    requestTimeoutMs?: number;
  }): Promise<boolean> => {
    try {
      const { client } = await $getActiveDigiCertCa(caId, { requestTimeoutMs });
      await client.cancelOrderReissue(orderId, "Canceled from Infisical");
      logger.info(`DigiCert reissue canceled [caId=${caId}] [orderId=${orderId}]`);
      return true;
    } catch (error) {
      logger.warn(error, `Failed to cancel DigiCert reissue [caId=${caId}] [orderId=${orderId}]`);
      return false;
    }
  };

  const cancelPendingRequest = async ({
    caId,
    metadata
  }: {
    caId: string;
    metadata: string | null | undefined;
  }): Promise<void> => {
    if (!metadata) return;

    let parsedMetadata: unknown;
    try {
      parsedMetadata = JSON.parse(metadata);
    } catch {
      return;
    }

    const parsed = DigiCertCertificateRequestMetadataSchema.safeParse(parsedMetadata);
    if (!parsed.success || parsed.data.digicert.previousCertificateId === undefined) return;

    const { orderId, previousCertificateId, organizationId, productNameId } = parsed.data.digicert;
    const cancelFailedError = new BadRequestError({
      message: `DigiCert didn't cancel the reissue on order ${orderId}, so the request is still open. Try again in a few minutes, or cancel the reissue in DigiCert CertCentral.`
    });

    let currentCertificateId: number | undefined;
    try {
      const { client } = await $getActiveDigiCertCa(caId);
      currentCertificateId = (await $getOrderForCa(client, { organizationId, productNameId }, orderId)).certificate?.id;
    } catch (error) {
      logger.warn(
        error,
        `Failed to read DigiCert order before canceling its reissue [caId=${caId}] [orderId=${orderId}]`
      );
      throw cancelFailedError;
    }
    if (currentCertificateId !== previousCertificateId) {
      throw new BadRequestError({
        message: `DigiCert already issued the reissue on order ${orderId}, so it can't be canceled. It's added to Infisical on the next check.`
      });
    }
    if (!(await cancelReissue({ caId, orderId }))) throw cancelFailedError;
  };

  const fetchAndAttachIssuedCertificate = async ({
    caId,
    certificateRequest,
    digicertCertificateId,
    digicertOrderId,
    encryptedPrivateKey,
    isRenewal,
    originalCertificateId,
    applicationId,
    onAttachCertificate
  }: {
    caId: string;
    certificateRequest: {
      id: string;
      profileId?: string | null;
      commonName?: string | null;
      altNames?: string | null;
      keyUsages?: string[] | null;
      extendedKeyUsages?: string[] | null;
      keyAlgorithm?: string | null;
      signatureAlgorithm?: string | null;
    };
    digicertCertificateId: number;
    digicertOrderId: number;
    encryptedPrivateKey?: Buffer;
    isRenewal?: boolean;
    originalCertificateId?: string;
    applicationId?: string | null;
    onAttachCertificate?: (certificateId: string, tx: Knex) => Promise<boolean>;
  }): Promise<{
    certificateId: string | null;
    certificatePem: string;
    replacedCertificateId: string | null;
  }> => {
    const ca = await certificateAuthorityDAL.findByIdWithAssociatedCa(caId);
    if (!ca.externalCa || ca.externalCa.type !== CaType.DIGICERT) {
      throw new BadRequestError({ message: "CA is not a DigiCert certificate authority" });
    }
    const digicertCa = castDbEntryToDigiCertCertificateAuthority(ca);

    const { apiKey, baseUrl } = await getDigiCertClientCredentials(
      digicertCa.configuration.appConnectionId,
      appConnectionDAL,
      kmsDataKeyService
    );
    const client = createDigiCertApiClient(apiKey, baseUrl);

    const pemBundle = await client.downloadCertificatePem(digicertCertificateId);
    const { leaf, chain } = extractLeafAndChain(pemBundle);

    const certObj = new x509.X509Certificate(leaf);
    const parsedFields = extractExternallyIssuedCertificateFields(certObj);

    const certificateManagerKmsId = await kmsDataKeyService.getProjectCertificateKmsKeyId(ca.projectId);
    const kmsEncryptor = await kmsKeyService.encryptWithKmsKey({ kmsId: certificateManagerKmsId });

    const { cipherTextBlob: encryptedCertificate } = await kmsEncryptor({
      plainText: Buffer.from(new Uint8Array(certObj.rawData))
    });
    const { cipherTextBlob: encryptedCertificateChain } = await kmsEncryptor({
      plainText: Buffer.from(chain)
    });

    const authorizedApplicationId = applicationId ?? null;
    let lockedAppSyncIds = new Set<string>();
    if (isRenewal && originalCertificateId && authorizedApplicationId) {
      const primary = pkiSyncDAL.primaryNode();
      const currentCertificateId = await findEndOfRenewalChain(certificateDAL, originalCertificateId, { tx: primary });
      lockedAppSyncIds = new Set(
        await findApplicationSyncIdsLinkedToCertificate(
          { certificateId: currentCertificateId, applicationId: authorizedApplicationId },
          { certificateSyncDAL, pkiSyncDAL },
          primary
        )
      );
    }

    let replacedCertificateId: string | null = null;
    let createdCertificateId: string;
    try {
      createdCertificateId = await withSortedPkiSyncFilterLocks(keyStore, [...lockedAppSyncIds], () =>
        certificateDAL.transaction(async (tx) => {
          const cert = await certificateDAL.create(
            {
              ...parsedFields,
              caId: ca.id,
              applicationId: authorizedApplicationId ?? undefined,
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
                type: CaType.DIGICERT,
                orderId: digicertOrderId,
                certificateId: digicertCertificateId
              } satisfies TDigiCertExternalMetadata,
              renewedFromCertificateId: null
            },
            tx
          );

          if (onAttachCertificate && !(await onAttachCertificate(cert.id, tx))) {
            throw new DigiCertAttachSkippedError();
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

          let linkedId: string | null = null;
          if (isRenewal && originalCertificateId) {
            const visited = new Set<string>();
            let candidateId = await findEndOfRenewalChain(certificateDAL, originalCertificateId, {
              tx,
              excludeId: cert.id
            });
            let lockedCandidate = await certificateDAL.findByIdForUpdate(candidateId, tx);
            while (lockedCandidate?.renewedByCertificateId && !visited.has(candidateId)) {
              visited.add(candidateId);
              candidateId = await findEndOfRenewalChain(certificateDAL, candidateId, { tx, excludeId: cert.id });
              lockedCandidate = await certificateDAL.findByIdForUpdate(candidateId, tx);
            }

            if (lockedCandidate && (lockedCandidate.applicationId ?? null) === authorizedApplicationId) {
              linkedId = await linkRenewedCertificate(certificateDAL, candidateId, cert.id, tx);
              if (linkedId) {
                await inheritMetadataFromReplacedCertificate(resourceMetadataDAL, {
                  replacedCertificateId: linkedId,
                  renewedCertificateId: cert.id,
                  tx
                });

                if (!lockedCandidate.deletedAt) {
                  await addRenewedCertificateToInheritedSyncs(
                    {
                      replacedCertificateId: linkedId,
                      renewedCertificateId: cert.id,
                      projectId: ca.projectId,
                      applicationId: authorizedApplicationId,
                      lockedApplicationSyncIds: lockedAppSyncIds
                    },
                    { certificateSyncDAL, pkiSyncDAL, certificateDAL },
                    tx
                  );
                  replacedCertificateId = linkedId;
                }
              }
            }
          }

          if (!linkedId) {
            await copyMetadataFromRequestToCertificate(resourceMetadataDAL, {
              certificateRequestId: certificateRequest.id,
              certificateId: cert.id,
              tx
            });
          }

          return cert.id;
        })
      );
    } catch (error) {
      if (error instanceof DigiCertAttachSkippedError) {
        return {
          certificateId: null,
          certificatePem: leaf,
          replacedCertificateId: null
        };
      }
      throw error;
    }

    return {
      certificateId: createdCertificateId,
      certificatePem: leaf,
      replacedCertificateId
    };
  };

  const pollOrderForCertificate = async ({
    caId,
    orderId
  }: {
    caId: string;
    orderId: number;
  }): Promise<
    | { status: DigiCertPollOutcome.Issued; certificateId: number }
    | { status: DigiCertPollOutcome.Pending; orderStatus: string }
    | { status: DigiCertPollOutcome.Failed; orderStatus: string; reason: string }
  > => {
    const ca = await certificateAuthorityDAL.findByIdWithAssociatedCa(caId);
    if (!ca.externalCa || ca.externalCa.type !== CaType.DIGICERT) {
      throw new BadRequestError({ message: "CA is not a DigiCert certificate authority" });
    }
    const digicertCa = castDbEntryToDigiCertCertificateAuthority(ca);

    const { apiKey, baseUrl } = await getDigiCertClientCredentials(
      digicertCa.configuration.appConnectionId,
      appConnectionDAL,
      kmsDataKeyService
    );
    const client = createDigiCertApiClient(apiKey, baseUrl);

    const orderInfo = await client.getOrder(orderId);
    let orderStatus = orderInfo.status?.toLowerCase() ?? "unknown";
    let certificateId = orderInfo.certificate?.id;

    if (orderStatus === DigiCertOrderStatus.Pending) {
      const checkResult = await client.checkValidation(orderId);
      orderStatus = checkResult.order_status?.toLowerCase() ?? orderStatus;
      certificateId = checkResult.certificate_id ?? certificateId;
    }

    const isFinalisable = DIGICERT_FINAL_ISSUED_STATUSES.some((status) => status === orderStatus);
    if (isFinalisable && certificateId) {
      return { status: DigiCertPollOutcome.Issued, certificateId };
    }

    if (
      orderStatus === DigiCertOrderStatus.Rejected ||
      orderStatus === DigiCertOrderStatus.Canceled ||
      orderStatus === DigiCertOrderStatus.Expired ||
      orderStatus === DigiCertOrderStatus.Revoked
    ) {
      return { status: DigiCertPollOutcome.Failed, orderStatus, reason: `DigiCert order ${orderStatus}` };
    }

    return { status: DigiCertPollOutcome.Pending, orderStatus };
  };

  const assertOrderMatchesCertificate = async ({
    caId,
    orderId,
    certificatePem
  }: {
    caId: string;
    orderId: number;
    certificatePem: string;
  }) => {
    const ca = await certificateAuthorityDAL.findByIdWithAssociatedCa(caId);
    if (!ca.externalCa || ca.externalCa.type !== CaType.DIGICERT) {
      throw new BadRequestError({ message: `CA is not a DigiCert certificate authority [caId=${caId}]` });
    }

    const digicertCa = castDbEntryToDigiCertCertificateAuthority(ca);
    const { apiKey, baseUrl } = await getDigiCertClientCredentials(
      digicertCa.configuration.appConnectionId,
      appConnectionDAL,
      kmsDataKeyService
    );
    const client = createDigiCertApiClient(apiKey, baseUrl);

    const order = await $getOrderForCa(client, digicertCa.configuration, orderId);

    const digicertCertificateId = order.certificate?.id;
    if (!digicertCertificateId) {
      throw new BadRequestError({
        message: `DigiCert order ${orderId} has no issued certificate yet, so it cannot be linked.`
      });
    }

    const currentOrderCertificate = await $getCertificateLeaf(client, digicertCertificateId);
    if (!currentOrderCertificate.equal(new x509.X509Certificate(certificatePem))) {
      throw new BadRequestError({
        message: `DigiCert order ${orderId} was issued for a different certificate than the one being imported. Check the order number in DigiCert CertCentral.`
      });
    }

    return { certificateId: digicertCertificateId };
  };

  const revokeCertificate = async ({
    caId,
    serialNumber,
    reason,
    allowPendingApproval = false
  }: {
    caId: string;
    serialNumber: string;
    reason: CrlReason;
    allowPendingApproval?: boolean;
  }): Promise<{ requestId?: number; alreadyRevoked: boolean }> => {
    const ca = await certificateAuthorityDAL.findByIdWithAssociatedCa(caId);
    if (!ca.externalCa || ca.externalCa.type !== CaType.DIGICERT) {
      throw new BadRequestError({ message: `CA is not a DigiCert certificate authority [caId=${caId}]` });
    }

    const cert = await certificateDAL.findOneLiveFirst({ caId, serialNumber });
    if (!cert) {
      throw new NotFoundError({
        message: `Certificate not found for revocation [caId=${caId}] [serialNumber=${serialNumber}]`
      });
    }
    const parsedMetadata = DigiCertExternalMetadataSchema.safeParse(cert.externalMetadata);
    if (!parsedMetadata.success) {
      throw new BadRequestError({
        message: `Certificate has no DigiCert order reference in externalMetadata — cannot revoke on DigiCert [certificateId=${cert.id}]`
      });
    }
    const { orderId, certificateId: storedDigiCertCertificateId } = parsedMetadata.data;

    const digicertCa = castDbEntryToDigiCertCertificateAuthority(ca);
    const { apiKey, baseUrl } = await getDigiCertClientCredentials(
      digicertCa.configuration.appConnectionId,
      appConnectionDAL,
      kmsDataKeyService
    );
    const client = createDigiCertApiClient(
      apiKey,
      baseUrl,
      allowPendingApproval ? { requestTimeoutMs: DIGICERT_BOUNDED_REQUEST_TIMEOUT_MS } : undefined
    );

    let digicertCertificateId = storedDigiCertCertificateId;
    if (!digicertCertificateId) {
      const order = await client.getOrder(orderId);
      const currentCertificateId = order.certificate?.id;
      if (currentCertificateId) {
        const currentSerialNumber = await $getCertificateSerialNumber(client, currentCertificateId);
        if (currentSerialNumber !== cert.serialNumber.toLowerCase()) {
          throw new BadRequestError({
            message: `This certificate is no longer the current one on DigiCert order ${orderId}, and revoking the order would also revoke the certificate that replaced it. Revoke the certificate with serial number ${cert.serialNumber} in DigiCert CertCentral.`
          });
        }
        digicertCertificateId = currentCertificateId;
      }
    }

    try {
      const comments = `Revoked via Infisical. Reason: ${reason}`;
      const revokeOptions = { skipApproval: allowPendingApproval };
      const revocationRequest = digicertCertificateId
        ? await client.revokeCertificate(digicertCertificateId, comments, revokeOptions)
        : await client.revokeOrder(orderId, comments, revokeOptions);
      if (allowPendingApproval && revocationRequest) {
        if (revocationRequest.status === DigiCertRevocationRequestStatus.Rejected) {
          throw new BadRequestError({
            message: `DigiCert rejected the revocation request for order #${orderId}, so the certificate is still valid. Check the request in CertCentral.`
          });
        }
        if (revocationRequest.status !== DigiCertRevocationRequestStatus.Approved) {
          logger.info(
            `DigiCert revocation waiting for approval [caId=${caId}] [certificateId=${cert.id}] [orderId=${orderId}] [requestId=${revocationRequest.id}]`
          );
          return { requestId: revocationRequest.id, alreadyRevoked: false };
        }
      }
    } catch (err) {
      const message = (err as Error)?.message ?? "";
      if (message.includes("already_revoked") || message.includes("is_revoked")) {
        logger.info(
          `DigiCert certificate already revoked upstream, treating as success [caId=${caId}] [certificateId=${cert.id}] [orderId=${orderId}] [digicertCertificateId=${digicertCertificateId ?? "none"}]`
        );
        return { alreadyRevoked: true };
      }
      throw err;
    }

    logger.info(
      `DigiCert revocation submitted [caId=${caId}] [certificateId=${cert.id}] [orderId=${orderId}] [digicertCertificateId=${digicertCertificateId ?? "none"}] [reason=${reason}]`
    );
    return { alreadyRevoked: false };
  };

  const getRevocationRequestStatus = async ({ caId, requestId }: { caId: string; requestId: number }) => {
    const { client } = await $getActiveDigiCertCa(caId, { requestTimeoutMs: DIGICERT_BOUNDED_REQUEST_TIMEOUT_MS });
    const request = await client.getRequest(requestId);
    return request?.status ?? null;
  };

  return {
    createCertificateAuthority,
    updateCertificateAuthority,
    listCertificateAuthorities,
    orderCertificate,
    reissueCertificate,
    cancelReissue,
    cancelPendingRequest,
    fetchAndAttachIssuedCertificate,
    pollOrderForCertificate,
    revokeCertificate,
    getRevocationRequestStatus,
    assertOrderMatchesCertificate,
    orderCodeSigningCertificate: codeSigningFns.orderCodeSigningCertificate,
    reissueCodeSigningCertificate: codeSigningFns.reissueCodeSigningCertificate,
    findCodeSigningOrderByReference: codeSigningFns.findCodeSigningOrderByReference,
    assertCodeSigningOrderReusable: codeSigningFns.assertCodeSigningOrderReusable,
    getCodeSigningOrderStatus: codeSigningFns.getCodeSigningOrderStatus,
    fetchIssuedCodeSigningCertificate: codeSigningFns.fetchIssuedCodeSigningCertificate,
    prepareCodeSigningCertificateImport: codeSigningFns.prepareCodeSigningCertificateImport,
    downloadCodeSigningCertificate: codeSigningFns.downloadCodeSigningCertificate
  };
};

export type TDigiCertCertificateAuthorityFns = ReturnType<typeof DigiCertCertificateAuthorityFns>;
