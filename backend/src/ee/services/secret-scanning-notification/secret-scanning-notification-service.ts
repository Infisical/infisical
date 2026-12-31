import { ProjectMembershipRole } from "@app/db/schemas";
import { SecretScanningScanStatus, type TSecretScanningNotificationJob } from "@app/domains/domains";
import { NotificationType, TInAppNotificationService } from "@app/domains/platform/in-app-notifications/ce/module";
import { getConfig } from "@app/lib/config/env";
import { logger } from "@app/lib/logger";
import { TProjectMembershipDALFactory } from "@app/services/project-membership/project-membership-dal";
import { TProjectDALFactory } from "@app/services/project/project-dal";
import { SmtpTemplates, TSmtpService } from "@app/services/smtp/smtp-service";

type TSecretScanningNotificationServiceDeps = {
  projectDAL: Pick<TProjectDALFactory, "findById">;
  projectMembershipDAL: Pick<TProjectMembershipDALFactory, "findAllProjectMembers">;
  inAppNotificationService: Pick<TInAppNotificationService, "createUserNotifications">;
  smtpService: Pick<TSmtpService, "sendMail">;
};

// Secret Scanning sends alerts instead of these. This only drains the jobs pods running the previous release queued during
// a rolling deploy: their scans emitted no alert, so dropping them would lose the notification. Remove it in the next
// release, with the domain's port, the job type and both email templates.
export const secretScanningNotificationServiceFactory = ({
  projectDAL,
  projectMembershipDAL,
  inAppNotificationService,
  smtpService
}: TSecretScanningNotificationServiceDeps) => {
  const processNotification = async ({ dataSource, resourceName, ...payload }: TSecretScanningNotificationJob) => {
    const appCfg = getConfig();

    if (!appCfg.isSmtpConfigured) return;

    try {
      const { projectId } = dataSource;

      logger.info(
        `secretScanningV2Queue: Sending Status Notification [dataSourceId=${dataSource.id}] [resourceName=${resourceName}] [status=${payload.status}]`
      );

      const projectMembers = await projectMembershipDAL.findAllProjectMembers(projectId);
      const project = await projectDAL.findById(projectId);

      const recipients = projectMembers.filter((member) => {
        const isAdmin = member.roles.some((role) => role.role === ProjectMembershipRole.Admin);
        const isCompleted = payload.status === SecretScanningScanStatus.Completed;
        // We assume that the committer is one of the project members
        const isCommitter = isCompleted && payload.authorEmail === member.user.email;
        return isAdmin || isCommitter;
      });

      const timestamp = new Date().toISOString();

      const subjectLine =
        payload.status === SecretScanningScanStatus.Completed
          ? "Incident Alert: Secret(s) Leaked"
          : `Secret Scanning Failed`;

      await inAppNotificationService.createUserNotifications(
        recipients.map((member) => ({
          userId: member.userId,
          orgId: project.orgId,
          type:
            payload.status === SecretScanningScanStatus.Completed
              ? NotificationType.SECRET_SCANNING_SECRETS_DETECTED
              : NotificationType.SECRET_SCANNING_SCAN_FAILED,
          title: subjectLine,
          body:
            payload.status === SecretScanningScanStatus.Completed
              ? `Uncovered **${payload.numberOfSecrets}** secret(s) ${payload.isDiffScan ? " from a recent commit to" : " in"} **${resourceName}**.`
              : `Encountered an error while attempting to scan the resource **${resourceName}**: ${payload.errorMessage}`,
          link:
            payload.status === SecretScanningScanStatus.Completed
              ? `/organizations/${project.orgId}/projects/secret-scanning/${projectId}/findings?scanId=${payload.scanId}`
              : `/organizations/${project.orgId}/projects/secret-scanning/${projectId}/data-sources/${dataSource.type}/${dataSource.id}`
        }))
      );

      await smtpService.sendMail({
        recipients: recipients.map((member) => member.user.email!).filter(Boolean),
        template:
          payload.status === SecretScanningScanStatus.Completed
            ? SmtpTemplates.SecretScanningV2SecretsDetected
            : SmtpTemplates.SecretScanningV2ScanFailed,
        subjectLine,
        substitutions:
          payload.status === SecretScanningScanStatus.Completed
            ? {
                authorName: payload.authorName,
                authorEmail: payload.authorEmail,
                resourceName,
                numberOfSecrets: payload.numberOfSecrets,
                isDiffScan: payload.isDiffScan,
                url: encodeURI(
                  `${appCfg.SITE_URL}/organizations/${project.orgId}/projects/secret-scanning/${projectId}/findings?scanId=${payload.scanId}`
                ),
                timestamp
              }
            : {
                dataSourceName: dataSource.name,
                resourceName,
                timestamp,
                errorMessage: payload.errorMessage,
                url: encodeURI(
                  `${appCfg.SITE_URL}/organizations/${project.orgId}/projects/secret-scanning/${projectId}/data-sources/${dataSource.type}/${dataSource.id}`
                )
              }
      });
    } catch (error) {
      logger.error(
        error,
        `secretScanningV2Queue: Failed to Send Status Notification [dataSourceId=${dataSource.id}] [resourceName=${resourceName}] [status=${payload.status}]`
      );
      throw error;
    }
  };

  return { processNotification };
};
