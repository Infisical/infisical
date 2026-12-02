import { TInAppNotificationService, NotificationType } from "@app/domains/platform/in-app-notifications/ce/module";
import { logger } from "@app/lib/logger";
import { TPkiApplicationDALFactory } from "@app/services/pki-application/pki-application-dal";
import { TProjectDALFactory } from "@app/services/project/project-dal";

import { TPkiSyncDALFactory } from "./pki-sync-dal";
import { PkiSyncFailureKind } from "./pki-sync-enums";

const FAILURE_TITLES: Record<PkiSyncFailureKind, string> = {
  [PkiSyncFailureKind.HealthCheck]: "Certificate sync health check failed",
  [PkiSyncFailureKind.Sync]: "Certificate sync failed",
  [PkiSyncFailureKind.PostSyncCommand]: "Certificate sync post-sync command failed"
};

export const notifyPkiSyncFailure = async (
  {
    pkiSync,
    kind,
    message
  }: {
    pkiSync: { id: string; name: string; projectId: string; applicationId?: string | null };
    kind: PkiSyncFailureKind;
    message: string;
  },
  deps: {
    pkiSyncDAL: Pick<TPkiSyncDALFactory, "findFailureNotificationRecipients">;
    projectDAL: Pick<TProjectDALFactory, "findById">;
    pkiApplicationDAL: Pick<TPkiApplicationDALFactory, "findById">;
    inAppNotificationService: Pick<TInAppNotificationService, "createUserNotifications">;
  }
) => {
  const { applicationId } = pkiSync;
  if (!applicationId) return;

  try {
    const [recipients, project, application] = await Promise.all([
      deps.pkiSyncDAL.findFailureNotificationRecipients({ projectId: pkiSync.projectId, applicationId }),
      deps.projectDAL.findById(pkiSync.projectId),
      deps.pkiApplicationDAL.findById(applicationId)
    ]);

    if (!recipients.length || !project || !application) {
      logger.warn(
        `PKI sync failure had no notification recipients [syncId=${pkiSync.id}] [kind=${kind}] [applicationId=${applicationId}]`
      );
      return;
    }

    const basePath = `/organizations/${project.orgId}/cert-manager`;
    const link = `${basePath}/applications/${encodeURIComponent(application.name)}?selectedTab=syncs`;

    await deps.inAppNotificationService.createUserNotifications(
      recipients.map((userId) => ({
        userId,
        orgId: project.orgId,
        type: NotificationType.PKI_SYNC_FAILED,
        title: FAILURE_TITLES[kind],
        body: `**${pkiSync.name}**: ${message}`,
        link
      }))
    );
  } catch (err) {
    logger.error(err, `Failed to notify PKI sync failure [syncId=${pkiSync.id}] [kind=${kind}]`);
  }
};
