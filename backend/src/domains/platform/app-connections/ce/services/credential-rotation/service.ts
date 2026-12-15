import { z } from "zod";

import { EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";
import type { TDomainQueue } from "@app/domains/lib/jobs";
import type { TDomainKeyStore } from "@app/domains/lib/key-store";
import { TTransactionRunner } from "@app/domains/lib/transactions";
import { TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import { logger } from "@app/lib/logger";
import type { QueueJobs, QueueName } from "@app/queue";

import { TAppConnectionRecord } from "../../models/app-connection";
import { TAppConnection } from "../../models/app-connection-types";
import { ConnectionScope } from "../../models/connection-scope";
import { AppConnectionCredentialRotationStrategy } from "../../models/credential-rotation/app-connection-credential-rotation-enums";
import {
  TAppConnectionCredentialCredentials,
  TAppConnectionCredentialRotationStrategyConfig,
  TCredentialRotationProviderServices
} from "../../models/credential-rotation/app-connection-credential-rotation-types";
import { AzureClientSecretCredentialRotationCredentialsSchema } from "../../models/credential-rotation/azure-client-secret-credential-rotation-types";
import { CredentialRotation } from "../../models/credential-rotation/credential-rotation";
import { LdapCredentialRotationCredentialsSchema } from "../../models/credential-rotation/ldap-credential-rotation-types";
import { TAppConnectionsStores, TCredentialRotationProviders, TGatewayServices } from "../dependencies";
import { decryptAppConnectionCredentials } from "../helpers/app-connection-credential-cipher";
import { storeConnectionCredentials } from "../helpers/credential-rotation-changes";
import {
  decryptCredentialRotationGeneratedCredentials,
  decryptStrategyConfig,
  encryptCredentialRotationGeneratedCredentials,
  encryptRotationMessage,
  parseRotationErrorMessage,
  rotationTiming
} from "./app-connection-credential-rotation-fns";

export type TTriggerAppConnectionCredentialRotationDTO = {
  connectionId: string;
};

const CREDENTIAL_ROTATION_CREDENTIALS_SCHEMA_MAP: Record<
  AppConnectionCredentialRotationStrategy,
  z.ZodSchema<TAppConnectionCredentialCredentials>
> = {
  [AppConnectionCredentialRotationStrategy.AzureClientSecret]: AzureClientSecretCredentialRotationCredentialsSchema,
  [AppConnectionCredentialRotationStrategy.LdapPassword]: LdapCredentialRotationCredentialsSchema
};

// Don't rename: old pods share these queues during a rolling deploy. Cast instead of imported since domains only
// take the queue module as a type.
export const CredentialRotationQueues = {
  schedule: "app-connection-credential-rotation" as QueueName.AppConnectionCredentialRotation,
  rotate: "app-connection-credential-rotation-rotate" as QueueName.AppConnectionCredentialRotationRotate,
  queueRotationsJob:
    "app-connection-credential-rotation-queue-rotations" as QueueJobs.AppConnectionCredentialRotationQueueRotations,
  rotateJob: "app-connection-credential-rotation-rotate" as QueueJobs.AppConnectionCredentialRotationRotate,
  sendNotificationJob:
    "app-connection-credential-rotation-send-notification" as QueueJobs.AppConnectionCredentialRotationSendNotification
};

export type TCredentialRotationService = {
  triggerRotation(dto: TTriggerAppConnectionCredentialRotationDTO): Promise<void>;
  rotateCredentials(
    rotationId: string,
    options: { jobId: string; shouldSendNotification: boolean; isFinalAttempt: boolean; isManualRotation?: boolean }
  ): Promise<void>;
};

/**
 * Runs rotations. No permission checks here: only `AppConnectionsService` and the rotation worker call this.
 * Creating, pausing and rescheduling a rotation happen inside the connection's own transaction, through
 * `services/helpers/credential-rotation-changes.ts`.
 */
export class CredentialRotationService implements TCredentialRotationService {
  constructor(
    private readonly stores: Omit<TAppConnectionsStores, "locks">,
    private readonly transactionRunner: TTransactionRunner<TAppConnectionsStores>,
    private readonly kmsDataKeyService: TKmsDataKeyService,
    private readonly keyStore: TDomainKeyStore,
    private readonly queueService: TDomainQueue,
    private readonly gateway: TGatewayServices,
    private readonly rotationProviders: TCredentialRotationProviders
  ) {}

  private providerServices(): TCredentialRotationProviderServices {
    const { gatewayConnectionService, gatewayRoutingService } = this.gateway;
    return { gatewayConnectionService, gatewayRoutingService };
  }

  /** Queues a manual rotation. Permission checks are handled by the caller. */
  async triggerRotation({ connectionId }: TTriggerAppConnectionCredentialRotationDTO) {
    const { stores } = this;
    if (!(await stores.appConnectionStore.findById(connectionId))) {
      throw new EntityNotFoundError({ message: `Connection ${connectionId} not found` });
    }

    const rotation = await stores.credentialRotationStore.findByConnectionId(connectionId);
    if (!rotation) {
      throw new EntityNotFoundError({ message: "Credential rotation is not configured for this connection" });
    }

    await this.queueService.queue(
      CredentialRotationQueues.rotate,
      CredentialRotationQueues.rotateJob,
      {
        rotationId: rotation.id,
        connectionId,
        queuedAt: new Date(),
        isManualRotation: true
      },
      {
        jobId: `app-connection-credential-rotation-manual-${rotation.id}-${Date.now()}`,
        removeOnFail: true,
        removeOnComplete: true
      }
    );
  }

  /**
   * Called by the queue worker. Issues a credential into the idle slot, stores it with the connection's new
   * credentials, then revokes what that slot held: creating first means a failure still leaves two valid secrets.
   */
  async rotateCredentials(
    rotationId: string,
    options: {
      jobId: string;
      shouldSendNotification: boolean;
      isFinalAttempt: boolean;
      isManualRotation?: boolean;
    }
  ) {
    const { stores, kmsDataKeyService } = this;
    const found = await stores.credentialRotationStore.findByIdWithConnection(rotationId);
    if (!found) throw new EntityNotFoundError({ message: `Rotation ${rotationId} not found` });

    const { rotation } = found;
    const { orgId, name: connectionName, isAutoRotationEnabled } = found.connection;
    const { connectionId, strategy } = rotation;
    // A failure is recorded on the rotation as loaded, so a success recorded before a failed commit is not saved.
    const loaded = rotation.toJSON();
    const outcome = {
      now: new Date(),
      jobId: options.jobId,
      isAutoRotationEnabled,
      isManualRotation: options.isManualRotation ?? false,
      timing: rotationTiming()
    };

    let connection: TAppConnectionRecord | undefined;
    try {
      const lock = await this.keyStore.acquireLock([`credential-rotation-lock-${rotationId}`], 60_000);

      try {
        connection = (await stores.appConnectionStore.findById(connectionId))?.toJSON();
        if (!connection) throw new Error(`Connection ${connectionId} not found`);

        const scope = { orgId, projectId: connection.projectId, kmsDataKeyService };
        const credentials = (await decryptAppConnectionCredentials({
          scope: ConnectionScope.of(connection),
          kmsDataKeyService,
          encryptedCredentials: connection.encryptedCredentials
        })) as Record<string, unknown>;
        const config = await decryptStrategyConfig<TAppConnectionCredentialRotationStrategyConfig>({
          ...scope,
          encryptedStrategyConfig: rotation.encryptedStrategyConfig
        });
        const generatedCredentials = await decryptCredentialRotationGeneratedCredentials({
          ...scope,
          encryptedGeneratedCredentials: rotation.encryptedGeneratedCredentials
        });

        const provider = this.rotationProviders[strategy](connection, this.providerServices());
        const { inactiveIndex } = rotation;
        const inactiveCredential = generatedCredentials[inactiveIndex];

        const parsedCredentials = CREDENTIAL_ROTATION_CREDENTIALS_SCHEMA_MAP[strategy].safeParse(credentials);
        if (!parsedCredentials.success) {
          throw new RuleViolationError({ message: `Failed to parse credentials for ${strategy} connection` });
        }

        const newCredential = await provider.createCredential(
          config,
          parsedCredentials.data,
          rotation.rotationInterval,
          inactiveIndex
        );
        const updatedCredentials = provider.mergeCredentials(
          credentials,
          newCredential
        ) as TAppConnection["credentials"];

        const updatedGeneratedCredentials = [...generatedCredentials];
        updatedGeneratedCredentials[inactiveIndex] = newCredential;
        rotation.recordSuccess({
          ...outcome,
          encryptedGeneratedCredentials: await encryptCredentialRotationGeneratedCredentials({
            ...scope,
            generatedCredentials: updatedGeneratedCredentials
          })
        });

        await this.transactionRunner.run(async ({ stores: txStores, tx }) => {
          await storeConnectionCredentials(
            { stores: txStores, dataKeyService: kmsDataKeyService.within(tx) },
            connectionId,
            updatedCredentials
          );
          await txStores.credentialRotationStore.save(rotation);
        });

        // Best effort: an old credential left behind is revoked by the next rotation of this slot.
        if (inactiveCredential) {
          try {
            logger.info(
              `credentialRotation: Revoking old credential [inactive-index=${inactiveIndex}] [rotationId=${rotationId}]`
            );
            await provider.revokeCredential(inactiveCredential, config, parsedCredentials.data);
          } catch (revokeError) {
            logger.warn(
              revokeError,
              `credentialRotation: Failed to revoke old credential [inactive-index=${inactiveIndex}] [rotationId=${rotationId}], will retry on next cycle`
            );
          }
        }

        logger.info(
          `credentialRotation: Successfully rotated [rotationId=${rotationId}] [connectionId=${connectionId}]`
        );
      } finally {
        await lock.release();
      }
    } catch (error) {
      logger.error(error, `credentialRotation: Failed to rotate [rotationId=${rotationId}]`);

      const failed = CredentialRotation.restore(loaded);
      failed.recordFailure({
        ...outcome,
        encryptedMessage: connection
          ? await encryptRotationMessage({
              orgId,
              projectId: connection.projectId,
              message: parseRotationErrorMessage(error),
              kmsDataKeyService
            })
          : undefined
      });
      await stores.credentialRotationStore.save(failed);

      if (options.shouldSendNotification && options.isFinalAttempt) {
        await this.queueService.queue(
          CredentialRotationQueues.schedule,
          CredentialRotationQueues.sendNotificationJob,
          {
            connectionId,
            connectionName,
            orgId,
            projectId: connection?.projectId,
            strategy,
            lastRotationAttemptedAt: outcome.now
          },
          {
            jobId: `app-connection-credential-rotation-notification-${rotationId}-${Date.now()}`,
            removeOnFail: true,
            removeOnComplete: true
          }
        );
      }

      throw error;
    }
  }
}
