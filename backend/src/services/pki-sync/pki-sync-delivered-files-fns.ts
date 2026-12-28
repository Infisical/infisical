import { TSyncMetadata } from "@app/services/certificate-sync/certificate-sync-schemas";
import { TCertificateDALFactory } from "@app/services/certificate/certificate-dal";
import { CertStatus } from "@app/services/certificate/certificate-types";

import { TPkiSyncWithCredentials } from "./pki-sync-types";

export const MAX_RENEWAL_HOPS_CHECKED = 10;

type TDeliveredSyncRecord = {
  certificateId?: string | null;
  externalIdentifier?: string | null;
  syncMetadata?: unknown;
};

type TCertificateLifecycle = {
  status: string;
  deletedAt?: Date | null;
  notAfter: Date;
};

export const isCertificateRetired = (certificate: TCertificateLifecycle) =>
  certificate.status !== CertStatus.ACTIVE || Boolean(certificate.deletedAt) || certificate.notAfter <= new Date();

export const getOwnDeliveredFiles = (syncMetadata: unknown): string[] => (syncMetadata as TSyncMetadata)?.files ?? [];

export const hasOwnDeliveredFiles = (syncMetadata: unknown) => getOwnDeliveredFiles(syncMetadata).length > 0;

export const getSyncRecordDeliveredPaths = (record: TDeliveredSyncRecord): string[] => {
  const files = getOwnDeliveredFiles(record.syncMetadata);
  return files.length ? files : [record.externalIdentifier].filter((filePath): filePath is string => Boolean(filePath));
};

export const isSlotHeldByRetainedCertificate = (
  pkiSync: Pick<TPkiSyncWithCredentials, "retainedDestinationIdentifiers" | "retainedCertificateIds">,
  syncRecords: TDeliveredSyncRecord[],
  slotIdentifier: string
) => {
  if (!pkiSync.retainedDestinationIdentifiers?.has(slotIdentifier)) return false;
  const slotHolderIds = syncRecords
    .filter((record) => record.externalIdentifier === slotIdentifier)
    .map((record) => record.certificateId)
    .filter((id): id is string => Boolean(id));
  return slotHolderIds.length > 0 && slotHolderIds.every((id) => pkiSync.retainedCertificateIds?.has(id));
};

const findCertificatesByIds = async (certificateDAL: Pick<TCertificateDALFactory, "find">, ids: string[]) =>
  new Map(ids.length ? (await certificateDAL.find({ $in: { id: ids } })).map((cert) => [cert.id, cert]) : []);

const findCertificatesWithUndeliveredRenewals = async (
  renewedCertificates: Array<{ id: string; renewedByCertificateId: string }>,
  certificateDAL: Pick<TCertificateDALFactory, "find">,
  syncRecordsByCertificateId: Map<string, TDeliveredSyncRecord>
) => {
  const undeliveredIds = new Set<string>();
  let pending = renewedCertificates.map(({ id, renewedByCertificateId }) => ({
    id,
    successorId: renewedByCertificateId
  }));
  for (let hop = 0; pending.length && hop < MAX_RENEWAL_HOPS_CHECKED; hop += 1) {
    pending = pending.filter(
      ({ successorId }) => !hasOwnDeliveredFiles(syncRecordsByCertificateId.get(successorId)?.syncMetadata)
    );
    // eslint-disable-next-line no-await-in-loop
    const successors = await findCertificatesByIds(certificateDAL, [
      ...new Set(pending.map(({ successorId }) => successorId))
    ]);
    pending = pending.flatMap(({ id, successorId }) => {
      const nextSuccessorId = successors.get(successorId)?.renewedByCertificateId;
      if (nextSuccessorId) return [{ id, successorId: nextSuccessorId }];
      undeliveredIds.add(id);
      return [];
    });
  }
  pending.forEach(({ id }) => undeliveredIds.add(id));
  return undeliveredIds;
};

export const findProtectedDeliveredCertificates = async ({
  pkiSync,
  syncRecords,
  activeCertificateIds,
  certificateDAL
}: {
  pkiSync: Pick<TPkiSyncWithCredentials, "unretainedSkippedCertificateIds">;
  syncRecords: TDeliveredSyncRecord[];
  activeCertificateIds: Set<string>;
  certificateDAL: Pick<TCertificateDALFactory, "findActiveCertificatesByIds" | "find">;
}): Promise<{ protectedCertificateIds: Set<string>; protectedPaths: Set<string> }> => {
  const untrackCandidateIds = syncRecords
    .map((record) => record.certificateId)
    .filter((id): id is string => Boolean(id) && !activeCertificateIds.has(id as string));
  const ownDeliveredIds = new Set(
    syncRecords
      .filter((record) => record.certificateId && hasOwnDeliveredFiles(record.syncMetadata))
      .map((record) => record.certificateId as string)
  );
  const protectedCertificateIds = new Set(
    (await certificateDAL.findActiveCertificatesByIds(untrackCandidateIds))
      .map((cert) => cert.id)
      .filter((id) => ownDeliveredIds.has(id) || !pkiSync.unretainedSkippedCertificateIds?.has(id))
  );

  const syncRecordsByCertificateId = new Map(
    syncRecords
      .filter((record): record is TDeliveredSyncRecord & { certificateId: string } => Boolean(record.certificateId))
      .map((record) => [record.certificateId, record])
  );
  const deliveredCandidateIds = untrackCandidateIds.filter(
    (id) => ownDeliveredIds.has(id) && !protectedCertificateIds.has(id)
  );
  const deliveredCandidates = await findCertificatesByIds(certificateDAL, deliveredCandidateIds);
  const renewedServingCertificates = [...deliveredCandidates.values()]
    .filter((cert) => cert.renewedByCertificateId && !isCertificateRetired(cert))
    .map((cert) => ({ id: cert.id, renewedByCertificateId: cert.renewedByCertificateId as string }));
  const stillServingIds = await findCertificatesWithUndeliveredRenewals(
    renewedServingCertificates,
    certificateDAL,
    syncRecordsByCertificateId
  );

  const protectedPaths = new Set<string>();
  stillServingIds.forEach((certificateId) => {
    protectedCertificateIds.add(certificateId);
    getOwnDeliveredFiles(syncRecordsByCertificateId.get(certificateId)?.syncMetadata).forEach((filePath) =>
      protectedPaths.add(filePath)
    );
  });

  return { protectedCertificateIds, protectedPaths };
};
