import { randomUUID } from "node:crypto";

import type { TDomainQueue } from "@app/domains/lib/jobs";
import { SmtpTemplates, TDomainMailer } from "@app/domains/lib/mail";
import { NotificationType, TInAppNotificationService } from "@app/domains/platform/in-app-notifications/ce/module";
import { logger } from "@app/lib/logger";

import { RotationSchedule, TRotationTiming } from "../../models/credential-rotation/rotation-schedule";
import { getCredentialRotationJobOptions } from "../credential-rotation/app-connection-credential-rotation-fns";
import { CredentialRotationQueues, TCredentialRotationService } from "../credential-rotation/service";
import { TCredentialRotationStore } from "../dependencies";
import { LegacyPorts } from "../helpers/legacy-ports";

export type TAppConnectionCredentialRotationRotateJobPayload = {
  rotationId: string;
  connectionId: string;
  queuedAt: Date;
  isManualRotation?: boolean;
};

export type TAppConnectionCredentialRotationSendNotificationJobPayload = {
  connectionId: string;
  connectionName: string;
  orgId: string;
  projectId?: string | null;
  strategy: string;
  lastRotationAttemptedAt: Date;
};

type TRotateJob = {
  id?: string;
  data: TAppConnectionCredentialRotationRotateJobPayload;
  attemptsMade: number;
  opts: { attempts?: number };
};

/** Runs queued rotations, queues the ones that are due, and tells admins when one keeps failing. */
export type TScheduledRotationService = {
  rotate(job: TRotateJob): Promise<void>;
  queueDueRotations(): Promise<void>;
  sendFailureNotification(payload: TAppConnectionCredentialRotationSendNotificationJobPayload): Promise<void>;
};

export class ScheduledRotationService implements TScheduledRotationService {
  constructor(
    private readonly credentialRotationStore: TCredentialRotationStore,
    private readonly credentialRotationService: TCredentialRotationService,
    private readonly queueService: TDomainQueue,
    private readonly mailer: TDomainMailer,
    private readonly inAppNotificationService: TInAppNotificationService,
    private readonly legacyPorts: LegacyPorts,
    private readonly rotationTiming: TRotationTiming,
    private readonly siteUrl: string | undefined
  ) {}

  async rotate(job: TRotateJob) {
    const { rotationId, queuedAt, isManualRotation } = job.data;
    const retryCount = job.attemptsMade;
    const retryLimit = job.opts.attempts || 1;
    const logDetails = `[rotationId=${rotationId}] [jobId=${job.id}] retryCount=[${retryCount}/${retryLimit}]`;

    try {
      const found = await this.credentialRotationStore.findByIdWithConnection(rotationId);
      if (!found) {
        logger.warn(`credentialRotationQueue: Rotation ${rotationId} not found, skipping`);
        return;
      }
      const { rotation } = found;

      if (!found.connection.isAutoRotationEnabled && !isManualRotation) {
        logger.info(`credentialRotationQueue: Skipping - Auto-Rotation Disabled ${logDetails}`);
        return;
      }

      if (rotation.lastRotatedAt && new Date(rotation.lastRotatedAt).getTime() >= new Date(queuedAt).getTime()) {
        logger.info(`credentialRotationQueue: Skipping - Rotated Since Queue ${logDetails}`);
        return;
      }

      await this.credentialRotationService.rotateCredentials(rotationId, {
        jobId: job.id || randomUUID(),
        shouldSendNotification: true,
        isFinalAttempt: retryCount + 1 >= retryLimit,
        isManualRotation
      });

      logger.info(`credentialRotationQueue: Credentials Rotated ${logDetails}`);
    } catch (error) {
      logger.error(error, `credentialRotationQueue: Failed to Rotate ${logDetails}`);
      throw error;
    }
  }

  async queueDueRotations() {
    try {
      const rotateBy = RotationSchedule.nextSlot(new Date(), this.rotationTiming);
      const currentTime = new Date();
      const rotations = await this.credentialRotationStore.listDue(rotateBy);

      logger.info(
        `credentialRotationQueue: Queue Rotations [currentTime=${currentTime.toISOString()}] [rotateBy=${rotateBy.toISOString()}] [count=${rotations.length}]`
      );

      for await (const rotation of rotations) {
        logger.info(
          `credentialRotationQueue: Queue Rotation [rotationId=${rotation.id}] [nextRotationAt=${
            rotation.nextRotationAt ? new Date(rotation.nextRotationAt).toISOString() : "null"
          }]`
        );

        const data: TAppConnectionCredentialRotationRotateJobPayload = {
          rotationId: rotation.id,
          connectionId: rotation.connectionId,
          queuedAt: currentTime
        };

        if (this.rotationTiming.isTestMode) {
          logger.warn("credentialRotationQueue: Manually rotating for test mode");
          await this.credentialRotationService.rotateCredentials(rotation.id, {
            jobId: randomUUID(),
            shouldSendNotification: true,
            isFinalAttempt: true,
            isManualRotation: false
          });
        } else {
          await this.queueService.queue(
            CredentialRotationQueues.rotate,
            CredentialRotationQueues.rotateJob,
            data,
            getCredentialRotationJobOptions(rotation, this.rotationTiming)
          );
        }
      }
    } catch (error) {
      logger.error(error, "credentialRotationQueue: Queue Rotations Error:");
      throw error;
    }
  }

  async sendFailureNotification(payload: TAppConnectionCredentialRotationSendNotificationJobPayload) {
    try {
      logger.info(`credentialRotationQueue: Sending Failure Notification [connectionId=${payload.connectionId}]`);

      const recipients = await this.legacyPorts.get().findRotationFailureRecipients(payload);
      const rotationUrl = encodeURI(
        payload.projectId
          ? `${this.siteUrl}/organizations/${payload.orgId}/projects/secret-management/${payload.projectId}/app-connections`
          : `${this.siteUrl}/organizations/${payload.orgId}/app-connections`
      );
      const rotationType = payload.strategy;

      await this.inAppNotificationService.createUserNotifications(
        recipients.userIds.map((userId) => ({
          userId,
          orgId: payload.orgId,
          type: NotificationType.CREDENTIAL_ROTATION_FAILED,
          title: "Credential Rotation Failed",
          body: `Your **${rotationType}** credential rotation for connection **${payload.connectionName}** failed to rotate.`,
          link: rotationUrl
        }))
      );

      await this.mailer.sendMail({
        recipients: recipients.emails,
        template: SmtpTemplates.CredentialRotationFailed,
        subjectLine: "Credential Rotation Failed",
        substitutions: {
          connectionName: payload.connectionName,
          rotationType,
          content: `Your ${rotationType} credential rotation failed during its scheduled rotation. The last rotation attempt occurred at ${new Date(
            payload.lastRotationAttemptedAt
          ).toISOString()}. Please check the rotation status in Infisical for more details.`,
          projectName: recipients.projectName,
          rotationUrl
        }
      });
    } catch (error) {
      logger.error(
        error,
        `credentialRotationQueue: Failed to Send Notification [connectionId=${payload.connectionId}]`
      );
      throw error;
    }
  }
}
