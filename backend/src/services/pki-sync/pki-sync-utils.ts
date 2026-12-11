import { Knex } from "knex";

import { AuditLogInfo, EventType, TAuditLogServiceFactory } from "@app/ee/services/audit-log/audit-log-types";
import { ActorType } from "@app/lib/auth/actor-types";
import { logger } from "@app/lib/logger";

import { TCertificateSyncDALFactory } from "../certificate-sync/certificate-sync-dal";
import { TCertificateDALFactory } from "../certificate/certificate-dal";
import { linkRenewedCertificate } from "../certificate/certificate-fns";
import { TPkiApplicationDALFactory } from "../pki-application/pki-application-dal";
import { TResourceMetadataDALFactory } from "../resource-metadata/resource-metadata-dal";
import { inheritMetadataFromReplacedCertificate } from "../resource-metadata/resource-metadata-fns";
import { TPkiSyncDALFactory } from "./pki-sync-dal";
import { PkiSync } from "./pki-sync-enums";
import { hasAnyPkiSyncFilter } from "./pki-sync-filter-fns";
import {
  applyPkiSyncCertificateDiff,
  assertPkiSyncCanHoldMatchedCertificates,
  computePkiSyncCertificateDiff,
  describePkiSyncApplication,
  TPkiSyncReconcileTarget
} from "./pki-sync-filter-reconcile-fns";
import { assertPkiSyncCanHoldCertificateCount } from "./pki-sync-fns";
import {
  TPkiSyncFilters,
  TQueuePkiSyncRemoveCertificatesByIdDTO,
  TQueuePkiSyncSyncCertificatesByIdDTO
} from "./pki-sync-types";

type TPkiSyncQueueForReconcile = {
  queuePkiSyncLinkMatchingCertificates: (payload: { certificateId: string; applicationId: string }) => Promise<unknown>;
};

type TPkiSyncRunQueue = {
  queuePkiSyncSyncCertificatesById: (payload: TQueuePkiSyncSyncCertificatesByIdDTO) => Promise<unknown>;
};

export const triggerAutoSyncForSubscriber = async (
  subscriberId: string,
  dependencies: {
    pkiSyncDAL: Pick<TPkiSyncDALFactory, "find">;
    pkiSyncQueue: TPkiSyncRunQueue;
  }
) => {
  try {
    const pkiSyncs = await dependencies.pkiSyncDAL.find({
      subscriberId,
      isAutoSyncEnabled: true
    });

    // Queue sync jobs for each auto sync enabled PKI sync
    const syncPromises = pkiSyncs.map((pkiSync) =>
      dependencies.pkiSyncQueue.queuePkiSyncSyncCertificatesById({ syncId: pkiSync.id })
    );
    await Promise.all(syncPromises);
  } catch (error) {
    logger.error(error, `Failed to trigger auto sync for subscriber ${subscriberId}:`);
  }
};

export const triggerAutoSyncForCertificate = async (
  certificateId: string,
  dependencies: {
    certificateSyncDAL: Pick<TCertificateSyncDALFactory, "findPkiSyncIdsByCertificateId">;
    pkiSyncDAL: Pick<TPkiSyncDALFactory, "find">;
    pkiSyncQueue: TPkiSyncRunQueue;
  },
  tx?: Knex
) => {
  try {
    const pkiSyncIds = await dependencies.certificateSyncDAL.findPkiSyncIdsByCertificateId(certificateId, tx);

    if (pkiSyncIds.length === 0) {
      return;
    }

    const allPkiSyncs = await dependencies.pkiSyncDAL.find(
      {
        isAutoSyncEnabled: true,
        $in: {
          id: pkiSyncIds
        }
      },
      tx
    );

    const syncPromises = allPkiSyncs.map((pkiSync) =>
      dependencies.pkiSyncQueue.queuePkiSyncSyncCertificatesById({ syncId: pkiSync.id })
    );
    await Promise.all(syncPromises);
  } catch (error) {
    logger.error(error, `Failed to trigger auto sync for certificate ${certificateId}:`);
  }
};

export const queueCertificateFilterReconcile = async (
  certificateId: string,
  applicationId: string,
  pkiSyncQueue: Pick<TPkiSyncQueueForReconcile, "queuePkiSyncLinkMatchingCertificates">
) => {
  try {
    await pkiSyncQueue.queuePkiSyncLinkMatchingCertificates({ certificateId, applicationId });
  } catch (error) {
    logger.error(
      error,
      `Failed to queue a filter reconcile [certificateId=${certificateId}] [applicationId=${applicationId}]`
    );
  }
};

// Runs after the transaction that linked a renewal: delivers the new certificate to the syncs it took over and
// drops the certificate it replaced from the syncs whose filters it no longer matches.
export const syncRenewedCertificate = async (
  {
    renewedCertificateId,
    replacedCertificateId,
    applicationId
  }: { renewedCertificateId: string; replacedCertificateId: string; applicationId?: string | null },
  dependencies: Parameters<typeof triggerAutoSyncForCertificate>[1] & {
    certificateSyncDAL: Pick<TCertificateSyncDALFactory, "primaryNode">;
    pkiSyncQueue: Pick<TPkiSyncQueueForReconcile, "queuePkiSyncLinkMatchingCertificates">;
  }
) => {
  // The new certificate's sync links were written a moment ago, so a replica may not have them yet.
  await triggerAutoSyncForCertificate(
    renewedCertificateId,
    dependencies,
    dependencies.certificateSyncDAL.primaryNode()
  );
  if (applicationId) {
    await queueCertificateFilterReconcile(replacedCertificateId, applicationId, dependencies.pkiSyncQueue);
  }
};

export const triggerSyncsForDeletedCertificate = async (
  certificateId: string,
  pkiSyncIds: string[],
  dependencies: {
    pkiSyncDAL: Pick<TPkiSyncDALFactory, "find">;
    pkiSyncQueue: TPkiSyncRunQueue;
    auditLogService: Pick<TAuditLogServiceFactory, "createAuditLog">;
    pkiApplicationDAL: Pick<TPkiApplicationDALFactory, "findById">;
  },
  certificate: { commonName: string; projectId: string; applicationId?: string | null },
  auditLogInfo?: AuditLogInfo
) => {
  if (pkiSyncIds.length === 0) return;

  try {
    const pkiSyncs = await dependencies.pkiSyncDAL.find({ $in: { id: pkiSyncIds } });
    const applicationLabel = await describePkiSyncApplication(
      certificate.applicationId,
      dependencies.pkiApplicationDAL
    );

    await Promise.all(
      pkiSyncs.map((pkiSync) =>
        dependencies.auditLogService.createAuditLog({
          ...(auditLogInfo ?? { actor: { type: ActorType.PLATFORM, metadata: {} } }),
          projectId: certificate.projectId,
          event: {
            type: EventType.PKI_SYNC_UNLINK_CERTIFICATES,
            metadata: {
              pkiSyncId: pkiSync.id,
              name: pkiSync.name,
              count: 1,
              certificates: [{ id: certificateId, commonName: certificate.commonName }],
              removedFromDestination: Boolean(
                (pkiSync.syncOptions as { canRemoveCertificates?: boolean } | null)?.canRemoveCertificates
              ),
              ...applicationLabel
            }
          }
        })
      )
    );

    await Promise.all(
      pkiSyncs
        .filter((pkiSync) => pkiSync.isAutoSyncEnabled)
        .map((pkiSync) => dependencies.pkiSyncQueue.queuePkiSyncSyncCertificatesById({ syncId: pkiSync.id }))
    );
  } catch (error) {
    logger.error(error, `Failed to reconcile PKI syncs after deleting certificate ${certificateId}`);
  }
};

export const addRenewedCertificateToSyncs = async (
  oldCertificateId: string,
  newCertificateId: string,
  dependencies: {
    certificateSyncDAL: Pick<
      TCertificateSyncDALFactory,
      | "findPkiSyncIdsByCertificateId"
      | "addCertificates"
      | "findByPkiSyncAndCertificate"
      | "updateSyncMetadata"
      | "clearSyncMetadataFlag"
    >;
  },
  tx?: Knex,
  allowedPkiSyncIds?: Set<string>
) => {
  try {
    const rawPkiSyncIds = await dependencies.certificateSyncDAL.findPkiSyncIdsByCertificateId(oldCertificateId, tx);
    const pkiSyncIds = allowedPkiSyncIds ? rawPkiSyncIds.filter((id) => allowedPkiSyncIds.has(id)) : rawPkiSyncIds;

    if (pkiSyncIds.length === 0) {
      return;
    }

    const addPromises = pkiSyncIds.map(async (pkiSyncId) => {
      const oldCertificateRecord = await dependencies.certificateSyncDAL.findByPkiSyncAndCertificate(
        pkiSyncId,
        oldCertificateId,
        tx
      );

      await dependencies.certificateSyncDAL.addCertificates(
        pkiSyncId,
        [
          {
            certificateId: newCertificateId,
            externalIdentifier: oldCertificateRecord?.externalIdentifier || undefined
          }
        ],
        tx
      );

      const oldSyncMetadata = oldCertificateRecord?.syncMetadata as { isDefault?: boolean } | null;
      if (oldSyncMetadata?.isDefault) {
        await dependencies.certificateSyncDAL.updateSyncMetadata(pkiSyncId, newCertificateId, { isDefault: true }, tx);
        await dependencies.certificateSyncDAL.clearSyncMetadataFlag(pkiSyncId, "isDefault", tx, [oldCertificateId]);
      }
    });
    await Promise.all(addPromises);

    logger.info(`Successfully added renewed certificate ${newCertificateId} to PKI sync(s)`);
  } catch (error) {
    logger.error(error, `Failed to add renewed certificate ${newCertificateId} to syncs:`);
    throw error;
  }
};

export const findApplicationSyncIdsLinkedToCertificate = async (
  { certificateId, applicationId }: { certificateId: string; applicationId: string },
  dependencies: {
    certificateSyncDAL: Pick<TCertificateSyncDALFactory, "findPkiSyncIdsByCertificateId">;
    pkiSyncDAL: Pick<TPkiSyncDALFactory, "find">;
  },
  tx?: Knex
): Promise<string[]> => {
  const linkedSyncIds = await dependencies.certificateSyncDAL.findPkiSyncIdsByCertificateId(certificateId, tx);
  if (linkedSyncIds.length === 0) return [];
  const applicationSyncs = await dependencies.pkiSyncDAL.find({ applicationId, $in: { id: linkedSyncIds } }, tx);
  return applicationSyncs.map((pkiSync) => pkiSync.id);
};

export const addRenewedCertificateToInheritedSyncs = async (
  {
    replacedCertificateId,
    renewedCertificateId,
    projectId,
    applicationId,
    lockedApplicationSyncIds
  }: {
    replacedCertificateId: string;
    renewedCertificateId: string;
    projectId: string;
    applicationId: string | null;
    lockedApplicationSyncIds: Set<string>;
  },
  dependencies: {
    certificateSyncDAL: Pick<
      TCertificateSyncDALFactory,
      | "findPkiSyncIdsByCertificateId"
      | "addCertificates"
      | "findByPkiSyncAndCertificate"
      | "updateSyncMetadata"
      | "clearSyncMetadataFlag"
    >;
    pkiSyncDAL: Pick<TPkiSyncDALFactory, "find">;
    certificateDAL: Pick<TCertificateDALFactory, "findCertificatesMatchingSyncFilters">;
  },
  tx: Knex
) => {
  const linkedSyncIds = await dependencies.certificateSyncDAL.findPkiSyncIdsByCertificateId(replacedCertificateId, tx);
  if (linkedSyncIds.length === 0) return;

  const linkedSyncs = await dependencies.pkiSyncDAL.find({ $in: { id: linkedSyncIds } }, tx);
  const inheritedSyncIds = new Set<string>();
  for (const pkiSync of linkedSyncs) {
    if (!pkiSync.applicationId) {
      inheritedSyncIds.add(pkiSync.id);
    } else if (pkiSync.applicationId === applicationId && lockedApplicationSyncIds.has(pkiSync.id)) {
      const filters = pkiSync.filters as TPkiSyncFilters | null;
      if (hasAnyPkiSyncFilter(filters)) {
        // eslint-disable-next-line no-await-in-loop
        const matched = await dependencies.certificateDAL.findCertificatesMatchingSyncFilters(
          filters,
          { projectId, applicationId: pkiSync.applicationId, certificateId: renewedCertificateId },
          { tx }
        );
        if (matched.length > 0) {
          inheritedSyncIds.add(pkiSync.id);
        }
      }
    }
  }

  if (inheritedSyncIds.size > 0) {
    await addRenewedCertificateToSyncs(
      replacedCertificateId,
      renewedCertificateId,
      { certificateSyncDAL: dependencies.certificateSyncDAL },
      tx,
      inheritedSyncIds
    );
  }
};

type TLinkRenewedCertificateDeps = {
  certificateDAL: Pick<TCertificateDALFactory, "findById" | "updateById">;
  certificateSyncDAL: Pick<
    TCertificateSyncDALFactory,
    | "findPkiSyncIdsByCertificateId"
    | "addCertificates"
    | "findByPkiSyncAndCertificate"
    | "updateSyncMetadata"
    | "clearSyncMetadataFlag"
  >;
  resourceMetadataDAL: Pick<TResourceMetadataDALFactory, "find" | "insertMany">;
};

// A renewed certificate drops out of every Certificate Sync and metadata filter, so the certificate that replaces
// it takes over its place in each sync and its metadata in the same transaction as the link.
export const linkRenewedCertificateWithSyncsAndMetadata = async (
  { certificateDAL, certificateSyncDAL, resourceMetadataDAL }: TLinkRenewedCertificateDeps,
  originalCertificateId: string,
  renewedCertificateId: string,
  tx: Knex
): Promise<string | null> => {
  const replacedCertificateId = await linkRenewedCertificate(
    certificateDAL,
    originalCertificateId,
    renewedCertificateId,
    tx
  );
  if (!replacedCertificateId) return null;

  await addRenewedCertificateToSyncs(replacedCertificateId, renewedCertificateId, { certificateSyncDAL }, tx);

  await inheritMetadataFromReplacedCertificate(resourceMetadataDAL, {
    replacedCertificateId,
    renewedCertificateId,
    tx
  });

  return replacedCertificateId;
};

type TReconcileCertificateAgainstSyncsDeps = {
  certificateDAL: Pick<
    TCertificateDALFactory,
    "findActiveCertificatesByIds" | "findCertificatesMatchingSyncFilters" | "find" | "primaryNode"
  >;
  certificateSyncDAL: Pick<
    TCertificateSyncDALFactory,
    | "findCertificateIdsByPkiSyncId"
    | "addCertificates"
    | "findByPkiSyncId"
    | "removeCertificates"
    | "transaction"
    | "primaryNode"
  >;
  pkiSyncDAL: Pick<TPkiSyncDALFactory, "find" | "findById" | "primaryNode">;
  pkiSyncQueue: TPkiSyncRunQueue & {
    queuePkiSyncRemoveCertificatesById: (payload: TQueuePkiSyncRemoveCertificatesByIdDTO) => Promise<unknown>;
  };
  auditLogService: Pick<TAuditLogServiceFactory, "createAuditLog">;
  pkiApplicationDAL: Pick<TPkiApplicationDALFactory, "findById">;
  withSyncFilterLock: <T>(syncId: string, run: () => Promise<T>) => Promise<T>;
};

const $reconcileCertificateAgainstSync = async (
  certificateId: string,
  applicationId: string,
  pkiSync: Awaited<ReturnType<TPkiSyncDALFactory["find"]>>[number],
  dependencies: TReconcileCertificateAgainstSyncsDeps
) => {
  const filters = pkiSync.filters as TPkiSyncFilters | null;
  const matched = hasAnyPkiSyncFilter(filters)
    ? await dependencies.certificateDAL.findCertificatesMatchingSyncFilters(filters, {
        projectId: pkiSync.projectId,
        applicationId,
        certificateId
      })
    : [];

  const existingCertificateIds = await dependencies.certificateSyncDAL.findCertificateIdsByPkiSyncId(
    pkiSync.id,
    dependencies.certificateSyncDAL.primaryNode()
  );
  const isLinked = existingCertificateIds.includes(certificateId);

  if (matched.length === 0) {
    if (!isLinked) return;

    const [certificate] = await dependencies.certificateDAL.find({
      projectId: pkiSync.projectId,
      $in: { id: [certificateId] }
    });

    await applyPkiSyncCertificateDiff(
      pkiSync as TPkiSyncReconcileTarget,
      {
        matched: [],
        toLink: [],
        toUnlink: [{ id: certificateId, commonName: certificate?.commonName ?? "" }]
      },
      dependencies
    );

    logger.info(
      `Unlinked certificate from PKI sync by filter [certificateId=${certificateId}] [pkiSyncId=${pkiSync.id}]`
    );
    return;
  }

  if (isLinked) return;

  const liveCertificates = await dependencies.certificateDAL.findActiveCertificatesByIds(
    existingCertificateIds,
    dependencies.certificateDAL.primaryNode()
  );
  const prospectiveCount = liveCertificates.length + 1;
  try {
    assertPkiSyncCanHoldCertificateCount(
      pkiSync.destination as PkiSync,
      pkiSync.syncOptions as Record<string, unknown> | undefined,
      pkiSync.destinationConfig,
      prospectiveCount
    );
  } catch (limitError) {
    logger.warn(
      limitError,
      `Certificate matched a sync's filters but the sync cannot hold it [certificateId=${certificateId}] [pkiSyncId=${pkiSync.id}]`
    );

    await dependencies.auditLogService.createAuditLog({
      projectId: pkiSync.projectId,
      actor: { type: ActorType.PLATFORM, metadata: {} },
      event: {
        type: EventType.PKI_SYNC_SKIP_CERTIFICATE,
        metadata: {
          pkiSyncId: pkiSync.id,
          name: pkiSync.name,
          certificateId,
          commonName: matched[0].commonName,
          reason: limitError instanceof Error ? limitError.message : "This sync cannot hold another certificate.",
          ...(await describePkiSyncApplication(pkiSync.applicationId, dependencies.pkiApplicationDAL))
        }
      }
    });
    return;
  }

  await applyPkiSyncCertificateDiff(
    pkiSync as TPkiSyncReconcileTarget,
    { matched, toLink: [{ id: certificateId, commonName: matched[0].commonName }], toUnlink: [] },
    dependencies
  );

  logger.info(`Linked certificate to PKI sync by filter [certificateId=${certificateId}] [pkiSyncId=${pkiSync.id}]`);
};

export const reconcileSyncFilters = async (syncId: string, dependencies: TReconcileCertificateAgainstSyncsDeps) => {
  await dependencies.withSyncFilterLock(syncId, async () => {
    const pkiSync = await dependencies.pkiSyncDAL.findById(syncId, dependencies.pkiSyncDAL.primaryNode());
    if (!pkiSync?.applicationId) return;

    const target = pkiSync as TPkiSyncReconcileTarget;
    const diff = await computePkiSyncCertificateDiff(target, pkiSync.filters as TPkiSyncFilters | null, dependencies);
    if (diff.toLink.length === 0 && diff.toUnlink.length === 0) return;

    let applicableDiff = diff;
    try {
      assertPkiSyncCanHoldMatchedCertificates(target, diff.matched.length);
    } catch (capError) {
      logger.warn(
        capError,
        `A filtered PKI sync matches more certificates than it can hold, so only detachments were applied [pkiSyncId=${syncId}]`
      );
      applicableDiff = { ...diff, toLink: [] };
      if (applicableDiff.toUnlink.length === 0) return;
    }

    const { linked, unlinked } = await applyPkiSyncCertificateDiff(target, applicableDiff, dependencies);
    logger.info(
      `Reconciled a filtered PKI sync [pkiSyncId=${syncId}] [linked=${linked.length}] [unlinked=${unlinked.length}]`
    );
  });
};

export const reconcileCertificateAgainstMatchingSyncs = async (
  certificateId: string,
  applicationId: string | null | undefined,
  dependencies: TReconcileCertificateAgainstSyncsDeps
) => {
  if (!applicationId) return;

  const pkiSyncs = await dependencies.pkiSyncDAL.find({ applicationId });

  await Promise.all(
    pkiSyncs.map(({ id }) =>
      dependencies.withSyncFilterLock(id, async () => {
        const pkiSync = await dependencies.pkiSyncDAL.findById(id, dependencies.pkiSyncDAL.primaryNode());
        if (!pkiSync) return;

        await $reconcileCertificateAgainstSync(certificateId, applicationId, pkiSync, dependencies);
      })
    )
  );
};
