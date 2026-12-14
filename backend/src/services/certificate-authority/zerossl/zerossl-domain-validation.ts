import { decryptAppConnection } from "@app/domains/platform/app-connections/ce/module";
import { TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import { delay } from "@app/lib/delay";
import { normalizeDnsName } from "@app/lib/dns-update";
import { logger } from "@app/lib/logger";

import { DNS_CNAME_RECORD_PROVIDERS } from "../dns-providers/dns-cname-records";
import { TDnsTxtRecordProviderDeps } from "../dns-providers/dns-txt-records";
import { isNameUnder, stripWildcard } from "../dns-providers/external-ca-dns-zones";
import { TZeroSslApiClient } from "./zerossl-api-client";
import { TZeroSslCertificateResponse, TZeroSslDcvRecord, TZeroSslDnsZone } from "./zerossl-certificate-authority-types";

const INITIAL_PROPAGATION_DELAY_MS = 3_000;
const CHALLENGE_VERIFY_MAX_ATTEMPTS = 3;
const CHALLENGE_VERIFY_RETRY_DELAY_MS = 10_000;
const findMostSpecificZone = (dnsZones: TZeroSslDnsZone[], domain: string): TZeroSslDnsZone | undefined => {
  const normalizedDomain = stripWildcard(normalizeDnsName(domain));
  return dnsZones
    .filter((zone) => isNameUnder(normalizedDomain, normalizeDnsName(zone.zoneName)))
    .reduce<TZeroSslDnsZone | undefined>(
      (best, zone) => (!best || zone.zoneName.length > best.zoneName.length ? zone : best),
      undefined
    );
};

export const matchZeroSslDcvRecords = (
  orderResponse: TZeroSslCertificateResponse,
  dnsZones?: TZeroSslDnsZone[]
): { allCovered: boolean; records: TZeroSslDcvRecord[]; uncoveredDomains: string[] } => {
  if (!dnsZones?.length) {
    return { allCovered: false, records: [], uncoveredDomains: [] };
  }

  const entries = Object.entries(orderResponse.validation?.other_methods ?? {});
  if (entries.length === 0) {
    return { allCovered: false, records: [], uncoveredDomains: [] };
  }

  const records: TZeroSslDcvRecord[] = [];
  const uncoveredDomains: string[] = [];
  const seenFqdns = new Set<string>();

  for (const [domain, detail] of entries) {
    const fqdn = detail?.cname_validation_p1?.trim();
    const target = detail?.cname_validation_p2?.trim();
    if (!fqdn || !target) {
      uncoveredDomains.push(domain);
      continue;
    }

    const zone = findMostSpecificZone(dnsZones, fqdn) ?? findMostSpecificZone(dnsZones, domain);
    if (!zone || !isNameUnder(normalizeDnsName(fqdn), normalizeDnsName(zone.zoneName))) {
      uncoveredDomains.push(domain);
      continue;
    }

    const key = normalizeDnsName(fqdn);
    if (!seenFqdns.has(key)) {
      seenFqdns.add(key);
      records.push({
        provider: zone.provider,
        appConnectionId: zone.appConnectionId,
        hostedZoneId: zone.hostedZoneId,
        zoneName: zone.zoneName,
        fqdn,
        target
      });
    }
  }

  if (uncoveredDomains.length > 0 || records.length === 0) {
    return { allCovered: false, records: [], uncoveredDomains };
  }

  return { allCovered: true, records, uncoveredDomains: [] };
};

export const zeroSslDomainValidationFactory = (
  deps: TDnsTxtRecordProviderDeps & {
    kmsDataKeyService: TKmsDataKeyService;
    onCleanupFailed?: (records: TZeroSslDcvRecord[]) => Promise<void>;
  }
) => {
  const { connectionAccessService, kmsDataKeyService } = deps;

  const $resolveConnection = async (appConnectionId: string) => {
    const appConnection = await connectionAccessService.findById(appConnectionId);
    if (!appConnection) {
      throw new Error(`DNS App Connection with ID '${appConnectionId}' no longer exists`);
    }
    return decryptAppConnection(appConnection, kmsDataKeyService);
  };

  const $applyToDcvRecords = async (
    records: TZeroSslDcvRecord[],
    action: (
      provider: (typeof DNS_CNAME_RECORD_PROVIDERS)[TZeroSslDcvRecord["provider"]],
      connection: Awaited<ReturnType<typeof $resolveConnection>>,
      record: TZeroSslDcvRecord
    ) => Promise<void>,
    options: {
      shouldStop?: () => Promise<boolean>;
      onRecordStart?: (record: TZeroSslDcvRecord) => void;
      onRecordError?: (record: TZeroSslDcvRecord, error: unknown) => void;
    } = {}
  ): Promise<{ applied: TZeroSslDcvRecord[]; stopped: boolean }> => {
    const connectionCache = new Map<string, Awaited<ReturnType<typeof $resolveConnection>>>();
    const applied: TZeroSslDcvRecord[] = [];
    for (const record of records) {
      // eslint-disable-next-line no-await-in-loop
      if (options.shouldStop && (await options.shouldStop())) {
        return { applied, stopped: true };
      }
      options.onRecordStart?.(record);
      try {
        let connection = connectionCache.get(record.appConnectionId);
        if (!connection) {
          // eslint-disable-next-line no-await-in-loop
          connection = await $resolveConnection(record.appConnectionId);
          connectionCache.set(record.appConnectionId, connection);
        }
        // eslint-disable-next-line no-await-in-loop
        await action(DNS_CNAME_RECORD_PROVIDERS[record.provider], connection, record);
        applied.push(record);
      } catch (error) {
        if (!options.onRecordError) throw error;
        options.onRecordError(record, error);
      }
    }
    return { applied, stopped: false };
  };

  const $toCnameRecord = (record: TZeroSslDcvRecord) => ({
    zoneId: record.hostedZoneId,
    zoneName: record.zoneName,
    fqdn: record.fqdn,
    target: record.target
  });

  const cleanupDcvRecords = async (
    records?: TZeroSslDcvRecord[],
    { reportFailures = true }: { reportFailures?: boolean } = {}
  ): Promise<TZeroSslDcvRecord[]> => {
    if (!records?.length) return [];

    const failed: TZeroSslDcvRecord[] = [];
    await $applyToDcvRecords(
      records,
      (provider, connection, record) => provider.deleteCnameRecord(connection, $toCnameRecord(record), deps),
      {
        onRecordError: (record, error) => {
          failed.push(record);
          logger.warn(
            `Best-effort cleanup of ZeroSSL DNS CNAME record failed [fqdn=${record.fqdn}] [zoneId=${record.hostedZoneId}]: ${error instanceof Error ? error.message : String(error)}`
          );
        }
      }
    );

    if (failed.length && reportFailures && deps.onCleanupFailed) {
      try {
        await deps.onCleanupFailed(failed);
      } catch (error) {
        logger.error(
          `ZeroSSL DNS CNAME validation records could not be deleted and the retry could not be scheduled, so they must be deleted manually: ${failed
            .map((record) => `[fqdn=${record.fqdn}] [zoneId=${record.hostedZoneId}] [provider=${record.provider}]`)
            .join(" ")}: ${error instanceof Error ? error.message : String(error)}`
        );
      }
    }

    return failed;
  };

  const ensureDcvRecords = async (
    records: TZeroSslDcvRecord[],
    options: {
      isCancelled?: () => Promise<boolean>;
      onWriteAttempt?: (record: TZeroSslDcvRecord) => void;
    } = {}
  ): Promise<{ written: TZeroSslDcvRecord[]; cancelled: boolean }> => {
    const { applied, stopped } = await $applyToDcvRecords(
      records,
      (provider, connection, record) => provider.upsertCnameRecord(connection, $toCnameRecord(record), deps),
      { shouldStop: options.isCancelled, onRecordStart: options.onWriteAttempt }
    );
    return { written: applied, cancelled: stopped };
  };

  const provisionAndVerifyCnameDcv = async ({
    records,
    caId,
    certificateId,
    client,
    onProgress,
    isCancelled
  }: {
    records: TZeroSslDcvRecord[];
    caId: string;
    certificateId: string;
    client: TZeroSslApiClient;
    onProgress: (message: string) => Promise<void>;
    isCancelled: () => Promise<boolean>;
  }): Promise<{
    recordsWritten: boolean;
    challengeTriggered: boolean;
    error?: string;
  }> => {
    if (!records.length) {
      return { recordsWritten: false, challengeTriggered: false };
    }

    await onProgress(
      `Creating ${records.length} DNS CNAME validation record${records.length > 1 ? "s" : ""} for ZeroSSL certificate ${certificateId}`
    );

    const attemptedRecords: TZeroSslDcvRecord[] = [];
    let writtenRecords: TZeroSslDcvRecord[];
    try {
      const ensured = await ensureDcvRecords(records, {
        isCancelled,
        onWriteAttempt: (record) => attemptedRecords.push(record)
      });
      if (ensured.cancelled) {
        await cleanupDcvRecords(ensured.written);
        return { recordsWritten: false, challengeTriggered: false };
      }
      writtenRecords = ensured.written;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logger.warn(
        `Failed to write ZeroSSL DNS CNAME validation record [caId=${caId}] [zerosslCertificateId=${certificateId}]: ${message}`
      );
      await cleanupDcvRecords(attemptedRecords);
      return { recordsWritten: false, challengeTriggered: false, error: message };
    }

    await onProgress(
      `DNS CNAME records created. Triggering ZeroSSL domain validation for certificate ${certificateId}`
    );

    let lastError: string | undefined;
    for (let attempt = 1; attempt <= CHALLENGE_VERIFY_MAX_ATTEMPTS; attempt += 1) {
      // eslint-disable-next-line no-await-in-loop
      if (await isCancelled()) {
        // eslint-disable-next-line no-await-in-loop
        await cleanupDcvRecords(writtenRecords);
        return { recordsWritten: false, challengeTriggered: false };
      }
      // eslint-disable-next-line no-await-in-loop
      await delay(attempt === 1 ? INITIAL_PROPAGATION_DELAY_MS : CHALLENGE_VERIFY_RETRY_DELAY_MS);
      // eslint-disable-next-line no-await-in-loop
      if (await isCancelled()) {
        // eslint-disable-next-line no-await-in-loop
        await cleanupDcvRecords(writtenRecords);
        return { recordsWritten: false, challengeTriggered: false };
      }
      try {
        // eslint-disable-next-line no-await-in-loop
        await client.verifyDomains(certificateId);
        return {
          recordsWritten: true,
          challengeTriggered: true
        };
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error);
        logger.warn(
          `ZeroSSL CNAME validation trigger attempt ${attempt}/${CHALLENGE_VERIFY_MAX_ATTEMPTS} did not succeed yet [caId=${caId}] [zerosslCertificateId=${certificateId}]: ${lastError}`
        );
      }
    }

    return { recordsWritten: true, challengeTriggered: false, error: lastError };
  };

  return {
    provisionAndVerifyCnameDcv,
    ensureDcvRecords,
    cleanupDcvRecords
  };
};
