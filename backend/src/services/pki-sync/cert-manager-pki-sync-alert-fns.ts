import { z } from "zod";

import { sealKnexTransaction } from "@app/domains/lib/transactions";
import {
  formatUtcDate,
  parseAlertEventPayload,
  TAlertContext,
  TAlertLifecycleService,
  TAlertLifecycleTransaction,
  TAlertPayload
} from "@app/domains/platform/alerting/ce/module";
import { PgSqlLock } from "@app/keystore/keystore";
import { getConfig } from "@app/lib/config/env";
import { toIdSet } from "@app/lib/fn";
import { isUuidV4 } from "@app/lib/validator/validate-uuid";
import {
  conditionResourceIds,
  deleteAlertsTargetingOnlyResource,
  filterIdsSchema,
  listAlertsNamingResources
} from "@app/services/certificate/cert-manager-alert-fns";
import { CERT_MANAGER_APPLICATION_RESOURCE_TYPE } from "@app/services/certificate/certificate-alert-events";

import { TAlertPkiSync } from "./cert-manager-pki-sync-alert-dal";
import { CERT_MANAGER_PKI_SYNC_RESOURCE_TYPE, PkiSyncFailedPayloadSchema } from "./pki-sync-alert-events";
import { TPkiSyncDALFactory } from "./pki-sync-dal";
import { PkiSync, PkiSyncAction, PkiSyncFailureKind } from "./pki-sync-enums";
import { PKI_SYNC_NAME_MAP } from "./pki-sync-maps";

export const ApplicationPkiSyncFilterSchema = z.object({
  syncIds: filterIdsSchema("syncIds", "certificate sync")
});

export const PkiSyncFilterSchema = ApplicationPkiSyncFilterSchema.extend({
  applicationIds: filterIdsSchema("applicationIds", "application")
});

export type TPkiSyncAlertTarget = TAlertPkiSync & {
  action: PkiSyncAction;
  failureKind: PkiSyncFailureKind;
  failureMessage: string | null;
  attemptedAt: Date;
};

export const toPkiSyncAlertTargets = (
  eventKey: string,
  rawPayload: unknown,
  syncs: TAlertPkiSync[]
): TPkiSyncAlertTarget[] => {
  const payload = parseAlertEventPayload(PkiSyncFailedPayloadSchema, eventKey, rawPayload);
  return syncs.map((sync) => ({
    ...sync,
    action: payload.action,
    failureKind: payload.failureKind,
    failureMessage: payload.failureMessage ?? null,
    attemptedAt: payload.attemptedAt
  }));
};

const ACTION_LABELS: Record<PkiSyncAction, string> = {
  [PkiSyncAction.SyncCertificates]: "Sync",
  [PkiSyncAction.ImportCertificates]: "Import",
  [PkiSyncAction.RemoveCertificates]: "Remove",
  [PkiSyncAction.HealthCheck]: "Health check"
};

const FAILURE_KIND_LABELS: Record<PkiSyncFailureKind, string> = {
  [PkiSyncFailureKind.Sync]: "Sync",
  [PkiSyncFailureKind.HealthCheck]: "Health check",
  [PkiSyncFailureKind.PostSyncCommand]: "Post-sync command"
};

const destinationName = (destination: PkiSync) => PKI_SYNC_NAME_MAP[destination] ?? destination;

const formatFailureSummary = (target: TPkiSyncAlertTarget) => {
  const destination = destinationName(target.destination);
  if (target.action === PkiSyncAction.HealthCheck) {
    return `Health check failed for ${destination} certificate sync '${target.name}'`;
  }
  if (target.action === PkiSyncAction.ImportCertificates) {
    return `${destination} certificate sync '${target.name}' failed to import certificates`;
  }
  if (target.action === PkiSyncAction.RemoveCertificates) {
    return `${destination} certificate sync '${target.name}' failed to remove certificates`;
  }
  if (target.failureKind === PkiSyncFailureKind.HealthCheck) {
    return `Pre-sync health check failed for ${destination} certificate sync '${target.name}'`;
  }
  if (target.failureKind === PkiSyncFailureKind.PostSyncCommand) {
    return `Post-sync command failed for ${destination} certificate sync '${target.name}'`;
  }
  return `${destination} certificate sync '${target.name}' failed to sync certificates`;
};

export const buildPkiSyncAlertPayload = ({
  alert,
  targets,
  viewUrl,
  webhookSource,
  resourceOwnerKind
}: {
  alert: TAlertContext;
  targets: TPkiSyncAlertTarget[];
  viewUrl: string;
  webhookSource?: string;
  resourceOwnerKind: string;
}): TAlertPayload => {
  const [first] = targets;
  const summary = first ? formatFailureSummary(first) : "Certificate sync failed";

  return {
    alert: {
      id: alert.id,
      name: alert.name,
      orgId: alert.orgId,
      ...(alert.projectId ? { projectId: alert.projectId } : {}),
      resourceType: alert.resourceType,
      ...(alert.resourceId ? { resourceId: alert.resourceId } : {}),
      viewUrl
    },
    eventKey: alert.eventType,
    eventLabel: "Failure",
    webhookType: `com.infisical.${alert.eventType}`,
    webhookSource,
    resourceKind: "Certificate Sync",
    resourceOwnerKind,
    severity: "error",
    summary,
    items: targets.map((target) => {
      const itemSummary = formatFailureSummary(target);
      return {
        id: target.id,
        title: target.name,
        summary: itemSummary,
        severity: "error",
        url: `${getConfig().SITE_URL}/organizations/${alert.orgId}/cert-manager/integrations/${target.id}${
          alert.resourceId && target.applicationName
            ? `?fromApplication=${encodeURIComponent(JSON.stringify(target.applicationName))}`
            : ""
        }`,
        fields: [
          { label: "Destination", value: destinationName(target.destination) },
          ...(!alert.resourceId && target.applicationName
            ? [{ label: "Application", value: target.applicationName }]
            : []),
          { label: "Action", value: ACTION_LABELS[target.action] },
          ...(target.action === PkiSyncAction.SyncCertificates && target.failureKind !== PkiSyncFailureKind.Sync
            ? [{ label: "Failure Stage", value: FAILURE_KIND_LABELS[target.failureKind] }]
            : []),
          { label: "Error", value: target.failureMessage || "An unknown error occurred" },
          { label: "Last Attempt", value: formatUtcDate(target.attemptedAt) }
        ],
        resource: {
          id: target.id,
          name: target.name,
          destination: target.destination,
          applicationId: target.applicationId,
          applicationName: target.applicationName,
          action: target.action,
          failureKind: target.failureKind,
          failureMessage: target.failureMessage,
          attemptedAt: target.attemptedAt.toISOString()
        }
      };
    })
  };
};

export const reapOrphanedPkiSyncAlerts = async (
  alertLifecycle: Pick<TAlertLifecycleTransaction, "listAlertsForResourceTypeForUpdate" | "deleteAlertsByIds">,
  {
    projectId,
    deletedApplicationIds = [],
    deletedSyncIds = [],
    findLiveApplicationIds,
    findLiveSyncs
  }: {
    projectId: string;
    deletedApplicationIds?: string[];
    deletedSyncIds?: string[];
    findLiveApplicationIds?: (ids: string[]) => Promise<string[]>;
    findLiveSyncs: (ids: string[]) => Promise<Array<{ id: string; applicationId: string | null }>>;
  }
): Promise<number> => {
  if (deletedApplicationIds.length === 0 && deletedSyncIds.length === 0) return 0;

  const alerts = await alertLifecycle.listAlertsForResourceTypeForUpdate({
    resourceType: CERT_MANAGER_PKI_SYNC_RESOURCE_TYPE,
    projectId
  });
  const deletedApps = toIdSet(deletedApplicationIds);
  const deletedSyncs = toIdSet(deletedSyncIds);

  const affectedAlertIds = new Set<string>([
    ...listAlertsNamingResources(alerts, "applicationIds", deletedApplicationIds).map((a) => a.alertId),
    ...listAlertsNamingResources(alerts, "syncIds", deletedSyncIds).map((a) => a.alertId)
  ]);
  if (affectedAlertIds.size === 0) return 0;

  const affectedAlerts = alerts.filter((alert) => affectedAlertIds.has(alert.id));
  const candidateAppIds = [
    ...new Set(
      affectedAlerts.flatMap((alert) =>
        (conditionResourceIds(alert.condition, "applicationIds") ?? []).filter((id) => !deletedApps.has(id))
      )
    )
  ].filter(isUuidV4);
  const candidateSyncIds = [
    ...new Set(
      affectedAlerts.flatMap((alert) =>
        (conditionResourceIds(alert.condition, "syncIds") ?? []).filter((id) => !deletedSyncs.has(id))
      )
    )
  ].filter(isUuidV4);

  const liveAppIds =
    candidateAppIds.length && findLiveApplicationIds ? toIdSet(await findLiveApplicationIds(candidateAppIds)) : null;
  const liveSyncRows = candidateSyncIds.length ? await findLiveSyncs(candidateSyncIds) : [];
  const liveSyncById = new Map(liveSyncRows.map((row) => [row.id.toLowerCase(), row]));

  const toDelete = affectedAlerts
    .filter((alert) => {
      const appIds = conditionResourceIds(alert.condition, "applicationIds");
      const syncIds = conditionResourceIds(alert.condition, "syncIds");
      const remainingAppIds = appIds?.filter((id) => !deletedApps.has(id)) ?? null;
      const survivingAppIds =
        remainingAppIds && liveAppIds ? remainingAppIds.filter((id) => liveAppIds.has(id)) : remainingAppIds;
      if (survivingAppIds && survivingAppIds.length === 0) return true;

      const remainingSyncIds = syncIds?.filter((id) => !deletedSyncs.has(id)) ?? null;
      const survivingSyncs = remainingSyncIds
        ? remainingSyncIds
            .map((id) => liveSyncById.get(id))
            .filter((row): row is { id: string; applicationId: string | null } => Boolean(row))
        : null;
      if (survivingSyncs && survivingSyncs.length === 0) return true;

      if (survivingAppIds && survivingSyncs) {
        const appSet = new Set(survivingAppIds);
        return !survivingSyncs.some((row) => row.applicationId && appSet.has(row.applicationId.toLowerCase()));
      }
      return false;
    })
    .map((alert) => alert.id);

  return alertLifecycle.deleteAlertsByIds(toDelete);
};

export const deletePkiSyncWithAlertCleanup = async (
  { pkiSyncId, projectId }: { pkiSyncId: string; projectId: string },
  {
    pkiSyncDAL,
    alertLifecycleService
  }: {
    pkiSyncDAL: Pick<TPkiSyncDALFactory, "transaction" | "deleteById" | "findByScope">;
    alertLifecycleService: Pick<TAlertLifecycleService, "within">;
  }
) =>
  pkiSyncDAL.transaction(async (tx) => {
    await tx.raw("SELECT pg_advisory_xact_lock(?)", [PgSqlLock.DeletePkiSync(projectId)]);
    const deleted = await pkiSyncDAL.deleteById(pkiSyncId, tx);
    if (!deleted) return undefined;

    const alertLifecycle = alertLifecycleService.within(sealKnexTransaction(tx));
    const findLiveSyncs = (ids: string[]) => pkiSyncDAL.findByScope({ projectId, syncIds: ids }, tx);

    await reapOrphanedPkiSyncAlerts(alertLifecycle, {
      projectId,
      deletedSyncIds: [deleted.id],
      findLiveSyncs
    });
    await deleteAlertsTargetingOnlyResource(alertLifecycle, {
      resourceType: CERT_MANAGER_APPLICATION_RESOURCE_TYPE,
      projectId,
      field: "syncIds",
      resourceId: deleted.id,
      findLiveIds: async (ids) => (await findLiveSyncs(ids)).map((row) => row.id)
    });

    return deleted;
  });
