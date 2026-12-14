import { z } from "zod";

import { EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";
import type { TDomainQueue } from "@app/domains/lib/jobs";
import type { TDomainKeyStore } from "@app/domains/lib/key-store";
import { TTransaction, TTransactionRunner } from "@app/domains/lib/transactions";
import { TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import { logger } from "@app/lib/logger";
import type { QueueJobs, QueueName } from "@app/queue";

import { TAppConnectionRecord } from "../../models/app-connection";
import {
  decryptAppConnectionCredentials,
  encryptAppConnectionCredentials,
  TCipherPairSource
} from "../../models/app-connection-credential-cipher";
import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TAppConnection } from "../../models/app-connection-types";
import {
  AppConnectionCredentialRotationStatus,
  AppConnectionCredentialRotationStrategy
} from "../../models/credential-rotation/app-connection-credential-rotation-enums";
import {
  TAppConnectionCredentialCredentials,
  TAppConnectionCredentialRotationStrategyConfig,
  TCreateAppConnectionCredentialRotationDTO,
  TCredentialRotationProviderServices,
  TTriggerAppConnectionCredentialRotationDTO,
  TUpdateAppConnectionCredentialRotationDTO
} from "../../models/credential-rotation/app-connection-credential-rotation-types";
import { AzureClientSecretCredentialRotationCredentialsSchema } from "../../models/credential-rotation/azure-client-secret-credential-rotation-types";
import { LdapCredentialRotationCredentialsSchema } from "../../models/credential-rotation/ldap-credential-rotation-types";
import { AzureAppConfigurationConnectionMethod } from "../../models/providers/azure-app-configuration/azure-app-configuration-connection-enums";
import { AzureClientSecretsConnectionMethod } from "../../models/providers/azure-client-secrets/azure-client-secrets-connection-enums";
import { AzureDevOpsConnectionMethod } from "../../models/providers/azure-devops/azure-devops-enums";
import { AzureDnsConnectionMethod } from "../../models/providers/azure-dns/azure-dns-connection-enums";
import { AzureEntraIdConnectionMethod } from "../../models/providers/azure-entra-id/azure-entra-id-connection-enums";
import { AzureKeyVaultConnectionMethod } from "../../models/providers/azure-key-vault/azure-key-vault-connection-enums";
import { LdapConnectionMethod } from "../../models/providers/ldap/ldap-connection-enums";
import { TAppConnectionsStores, TCredentialRotationProviders, TGatewayServices } from "../dependencies";
import {
  calculateNextRotationAt,
  decryptCredentialRotationGeneratedCredentials,
  decryptStrategyConfig,
  encryptCredentialRotationGeneratedCredentials,
  encryptRotationMessage,
  encryptStrategyConfig,
  expandCredentialRotation,
  parseRotationErrorMessage
} from "./app-connection-credential-rotation-fns";

const MAX_GENERATED_CREDENTIALS_LENGTH = 2;

const STRATEGY_MAP: Record<
  AppConnectionCredentialRotationStrategy,
  {
    app: TAppConnection["app"];
    method: TAppConnection["method"];
  }[]
> = {
  [AppConnectionCredentialRotationStrategy.AzureClientSecret]: [
    {
      app: AppConnectionProvider.AzureKeyVault,
      method: AzureKeyVaultConnectionMethod.ClientSecret
    },
    {
      app: AppConnectionProvider.AzureClientSecrets,
      method: AzureClientSecretsConnectionMethod.ClientSecret
    },
    {
      app: AppConnectionProvider.AzureAppConfiguration,
      method: AzureAppConfigurationConnectionMethod.ClientSecret
    },
    {
      app: AppConnectionProvider.AzureDevOps,
      method: AzureDevOpsConnectionMethod.ClientSecret
    },
    {
      app: AppConnectionProvider.AzureDNS,
      method: AzureDnsConnectionMethod.ClientSecret
    },
    {
      app: AppConnectionProvider.AzureEntraId,
      method: AzureEntraIdConnectionMethod.ClientSecret
    }
  ],
  [AppConnectionCredentialRotationStrategy.LdapPassword]: [
    {
      app: AppConnectionProvider.LDAP,
      method: LdapConnectionMethod.SimpleBind
    }
  ]
};

const CREDENTIAL_ROTATION_CREDENTIALS_SCHEMA_MAP: Record<
  AppConnectionCredentialRotationStrategy,
  z.ZodSchema<TAppConnectionCredentialCredentials>
> = {
  [AppConnectionCredentialRotationStrategy.AzureClientSecret]: AzureClientSecretCredentialRotationCredentialsSchema,
  [AppConnectionCredentialRotationStrategy.LdapPassword]: LdapCredentialRotationCredentialsSchema
};

// Don't rename: pods of the previous release share these queues during a rolling deploy. Cast, not imported,
// because a domain takes the queue module as a type only.
export const CredentialRotationQueues = {
  schedule: "app-connection-credential-rotation" as QueueName.AppConnectionCredentialRotation,
  rotate: "app-connection-credential-rotation-rotate" as QueueName.AppConnectionCredentialRotationRotate,
  queueRotationsJob:
    "app-connection-credential-rotation-queue-rotations" as QueueJobs.AppConnectionCredentialRotationQueueRotations,
  rotateJob: "app-connection-credential-rotation-rotate" as QueueJobs.AppConnectionCredentialRotationRotate,
  sendNotificationJob:
    "app-connection-credential-rotation-send-notification" as QueueJobs.AppConnectionCredentialRotationSendNotification
};

const getConnection = async (stores: Pick<TAppConnectionsStores, "appConnectionStore">, connectionId: string) => {
  const connection = await stores.appConnectionStore.findById(connectionId);
  if (!connection) throw new EntityNotFoundError({ message: `Connection ${connectionId} not found` });
  return connection.toJSON();
};

export type TCredentialRotationService = Pick<
  CredentialRotationService,
  "createRotation" | "updateRotation" | "getRotationByConnectionId" | "triggerRotation" | "rotateCredentials"
>;

/**
 * Rotates the credentials a connection signs in with. Permission checks are the caller's: only
 * `AppConnectionsService` and the rotation worker call it.
 */
export class CredentialRotationService {
  constructor(
    private readonly stores: Omit<TAppConnectionsStores, "locks">,
    private readonly transactionRunner: TTransactionRunner<TAppConnectionsStores>,
    private readonly kmsDataKeyService: TKmsDataKeyService,
    private readonly keyStore: Pick<TDomainKeyStore, "acquireLock">,
    private readonly queueService: Pick<TDomainQueue, "queue">,
    private readonly gateway: Pick<TGatewayServices, "gatewayConnectionService" | "gatewayRoutingService">,
    private readonly rotationProviders: TCredentialRotationProviders
  ) {}

  private providerServices(): TCredentialRotationProviderServices {
    const { gatewayConnectionService, gatewayRoutingService } = this.gateway;
    return { gatewayConnectionService, gatewayRoutingService };
  }

  private storesIn(tx: TTransaction) {
    return this.transactionRunner.within(tx).run(async ({ stores }) => stores);
  }

  // eslint-disable-next-line class-methods-use-this
  private getConnectionClientCredentials(
    connection: { orgId: string; encryptedCredentials: Buffer; projectId?: string | null },
    dataKeyService: TCipherPairSource
  ): Promise<Record<string, unknown>> {
    return decryptAppConnectionCredentials({
      orgId: connection.orgId,
      encryptedCredentials: connection.encryptedCredentials,
      kmsDataKeyService: dataKeyService,
      projectId: connection.projectId
    }) as Promise<Record<string, unknown>>;
  }

  private async updateConnectionCredentials(
    connectionId: string,
    updatedCredentials: TAppConnection["credentials"],
    stores: TAppConnectionsStores,
    tx: TTransaction
  ) {
    const connection = await getConnection(stores, connectionId);

    const encryptedCredentials = await encryptAppConnectionCredentials({
      orgId: connection.orgId,
      credentials: updatedCredentials,
      kmsDataKeyService: this.kmsDataKeyService.within(tx),
      projectId: connection.projectId
    });

    await stores.appConnectionStore.replaceCredentials(connectionId, encryptedCredentials);
  }

  /**
   * Create credential rotation for a connection, inside the caller's transaction: the connection row is written
   * first, so a rejected row fails before the provider is touched, and any later failure rolls back with it.
   * The caller runs the returned postCommitCallback, which revokes the replaced credential, once that
   * transaction has committed. Permission checks are handled by the caller (app-connection-endpoints).
   */
  async createRotation(dto: TCreateAppConnectionCredentialRotationDTO, tx: TTransaction) {
    const { connectionId, rotationInterval, rotateAtUtc } = dto;
    const stores = await this.storesIn(tx);

    const connection = await getConnection(stores, connectionId);

    const strategy = Object.values(AppConnectionCredentialRotationStrategy).find((s) =>
      STRATEGY_MAP[s].some(({ app, method }) => app === connection.app && method === connection.method)
    );

    if (!strategy) {
      throw new RuleViolationError({
        message: `Credential rotation is not supported for ${connection.app} connections with ${connection.method} method`
      });
    }

    const provider = this.rotationProviders[strategy](connection, this.providerServices());

    provider.validateConnectionMethod(connection.method);

    const existingRotation = await stores.credentialRotationStore.findByConnectionId(connectionId);
    if (existingRotation) {
      throw new RuleViolationError({ message: "Credential rotation is already configured for this connection" });
    }

    const txDataKeyService = this.kmsDataKeyService.within(tx);
    const credentials = await this.getConnectionClientCredentials(connection, txDataKeyService);

    const { strategyConfig, generatedCredentials, updatedCredentials, postCommitCallback } =
      await provider.issueInitialCredentials(credentials, rotationInterval);

    const now = new Date();

    const encryptedGeneratedCreds = await encryptCredentialRotationGeneratedCredentials({
      orgId: connection.orgId,
      projectId: connection.projectId,
      generatedCredentials,
      kmsDataKeyService: txDataKeyService
    });

    const encryptedConfig = await encryptStrategyConfig({
      orgId: connection.orgId,
      projectId: connection.projectId,
      config: strategyConfig,
      kmsDataKeyService: txDataKeyService
    });

    const nextRotationAt = calculateNextRotationAt({
      rotateAtUtc,
      isAutoRotationEnabled: true,
      rotationInterval,
      rotationStatus: AppConnectionCredentialRotationStatus.Success,
      isManualRotation: true,
      lastRotatedAt: now
    });

    await this.updateConnectionCredentials(
      connectionId,
      updatedCredentials as TAppConnection["credentials"],
      stores,
      tx
    );

    const rotation = await stores.credentialRotationStore.insert({
      connectionId,
      strategy,
      encryptedStrategyConfig: encryptedConfig,
      rotationInterval,
      rotateAtUtc: JSON.stringify(rotateAtUtc),
      rotationStatus: AppConnectionCredentialRotationStatus.Success,
      lastRotatedAt: now,
      lastRotationAttemptedAt: now,
      nextRotationAt,
      activeIndex: 0,
      encryptedGeneratedCredentials: encryptedGeneratedCreds
    });

    return {
      rotation: await expandCredentialRotation(rotation, connection.orgId, connection.projectId, txDataKeyService),
      postCommitCallback
    };
  }

  /**
   * Update credential rotation config for a connection. Database writes only, so it is safe in the caller's
   * transaction. Permission checks are handled by the caller.
   */
  async updateRotation(dto: TUpdateAppConnectionCredentialRotationDTO, tx: TTransaction): Promise<void> {
    const { connectionId, rotationInterval, rotateAtUtc, isAutoRotationEnabled } = dto;
    const stores = await this.storesIn(tx);

    const existingRotation = await stores.credentialRotationStore.findByConnectionId(connectionId);
    if (!existingRotation) {
      throw new EntityNotFoundError({ message: "Credential rotation is not configured for this connection" });
    }

    // If disabling auto rotation, preserve the rotation record but null out nextRotationAt so cron won't pick it up
    if (isAutoRotationEnabled === false) {
      await stores.appConnectionStore.setAutoRotation(connectionId, false);
      await stores.credentialRotationStore.update(existingRotation.id, { nextRotationAt: null });

      return;
    }

    // If re-enabling auto rotation, recalculate nextRotationAt
    if (isAutoRotationEnabled === true && !existingRotation.nextRotationAt) {
      const resolvedRotateAtUtc = rotateAtUtc || (existingRotation.rotateAtUtc as { hours: number; minutes: number });
      const resolvedInterval = rotationInterval ?? existingRotation.rotationInterval;

      const nextRotationAt = calculateNextRotationAt({
        rotateAtUtc: resolvedRotateAtUtc,
        isAutoRotationEnabled: true,
        rotationInterval: resolvedInterval,
        rotationStatus: existingRotation.rotationStatus,
        isManualRotation: false,
        lastRotatedAt: existingRotation.lastRotatedAt ?? new Date()
      });

      await stores.appConnectionStore.setAutoRotation(connectionId, true);

      const updateData: Record<string, unknown> = { nextRotationAt };
      if (rotationInterval !== undefined) updateData.rotationInterval = rotationInterval;
      if (rotateAtUtc !== undefined) updateData.rotateAtUtc = JSON.stringify(rotateAtUtc);

      await stores.credentialRotationStore.update(existingRotation.id, updateData);
      return;
    }

    // Build update payload
    const updateData: Record<string, unknown> = {};

    if (rotationInterval !== undefined) {
      updateData.rotationInterval = rotationInterval;
    }

    if (rotateAtUtc !== undefined) {
      updateData.rotateAtUtc = JSON.stringify(rotateAtUtc);
    }

    // Recalculate nextRotationAt if schedule changed
    if (rotationInterval !== undefined || rotateAtUtc !== undefined) {
      const resolvedRotateAtUtc = rotateAtUtc || (existingRotation.rotateAtUtc as { hours: number; minutes: number });
      const resolvedInterval = rotationInterval ?? existingRotation.rotationInterval;

      if (existingRotation.lastRotatedAt) {
        updateData.nextRotationAt = calculateNextRotationAt({
          rotateAtUtc: resolvedRotateAtUtc,
          isAutoRotationEnabled: true,
          rotationInterval: resolvedInterval,
          rotationStatus: existingRotation.rotationStatus,
          isManualRotation: false,
          lastRotatedAt: existingRotation.lastRotatedAt
        });
      }
    }

    if (isAutoRotationEnabled !== undefined) {
      await stores.appConnectionStore.setAutoRotation(connectionId, isAutoRotationEnabled);
    }

    if (Object.keys(updateData).length === 0) return;

    await stores.credentialRotationStore.update(existingRotation.id, updateData);
  }

  /**
   * Get credential rotation config for a connection.
   * Permission checks are handled by the caller.
   */
  async getRotationByConnectionId(connectionId: string) {
    const { stores } = this;
    const connection = await getConnection(stores, connectionId);

    const rotation = await stores.credentialRotationStore.findByConnectionId(connectionId);
    if (!rotation) return null;

    return expandCredentialRotation(rotation, connection.orgId, connection.projectId, this.kmsDataKeyService);
  }

  /**
   * Trigger a manual credential rotation.
   * Permission checks are handled by the caller.
   */
  async triggerRotation(dto: TTriggerAppConnectionCredentialRotationDTO) {
    const { connectionId } = dto;
    const { stores } = this;

    const connection = await getConnection(stores, connectionId);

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

    return expandCredentialRotation(rotation, connection.orgId, connection.projectId, this.kmsDataKeyService);
  }

  /**
   * Core rotation logic. called by the queue worker
   * twoo credential self-rotation pattern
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
    const { stores } = this;
    const { kmsDataKeyService } = this;
    const providerServices = this.providerServices();
    const rotationWithConnection = await stores.credentialRotationStore.findByIdWithConnection(rotationId);
    if (!rotationWithConnection) throw new EntityNotFoundError({ message: `Rotation ${rotationId} not found` });

    const {
      connectionId,
      strategy,
      encryptedStrategyConfig: encryptedConfig,
      encryptedGeneratedCredentials: encryptedGenCreds,
      activeIndex,
      rotationInterval,
      connectionName,
      orgId,
      isAutoRotationEnabled
    } = rotationWithConnection;

    const now = new Date();
    const rotateAtUtc = rotationWithConnection.rotateAtUtc as { hours: number; minutes: number };

    let connection: TAppConnectionRecord | undefined;
    try {
      // Acquire lock to prevent concurrent rotations
      const lockKey = `credential-rotation-lock-${rotationId}`;
      const lock = await this.keyStore.acquireLock([lockKey], 60_000);

      try {
        // Decrypt connection credentials (for Graph API self-rotation)
        connection = (await stores.appConnectionStore.findById(connectionId))?.toJSON();
        if (!connection) throw new Error(`Connection ${connectionId} not found`);

        const credentials = await this.getConnectionClientCredentials(connection, kmsDataKeyService);

        // Decrypt strategy config and generated credentials
        const config = await decryptStrategyConfig<TAppConnectionCredentialRotationStrategyConfig>({
          orgId,
          projectId: connection.projectId,
          encryptedStrategyConfig: encryptedConfig,
          kmsDataKeyService
        });

        const generatedCredentials = await decryptCredentialRotationGeneratedCredentials({
          orgId,
          projectId: connection.projectId,
          encryptedGeneratedCredentials: encryptedGenCreds,
          kmsDataKeyService
        });

        const provider = this.rotationProviders[strategy as AppConnectionCredentialRotationStrategy](
          connection,
          providerServices
        );

        // Two-credential rotation: create-first, revoke-after.
        // This ordering ensures that if create fails, we still have 2 valid secrets.
        const inactiveIndex = (activeIndex + 1) % MAX_GENERATED_CREDENTIALS_LENGTH;
        const inactiveCredential = generatedCredentials[inactiveIndex];

        const credentialsSchema =
          CREDENTIAL_ROTATION_CREDENTIALS_SCHEMA_MAP[strategy as AppConnectionCredentialRotationStrategy];

        const parsedCredentials = credentialsSchema.safeParse(credentials);
        if (!parsedCredentials.success) {
          throw new RuleViolationError({
            message: `Failed to parse credentials for ${strategy} connection`
          });
        }

        // Step 1: Create new credential first (safe — worst case we have 3 secrets temporarily)
        const newCredential = await provider.createCredential(
          config,
          parsedCredentials.data,
          rotationInterval,
          inactiveIndex
        );

        // Step 2: Update connection credentials and rotation metadata atomically
        const updatedCredentials = provider.mergeCredentials(
          credentials,
          newCredential
        ) as TAppConnection["credentials"];

        const updatedGeneratedCredentials = [...generatedCredentials];
        updatedGeneratedCredentials[inactiveIndex] = newCredential;

        const encryptedUpdatedGenCreds = await encryptCredentialRotationGeneratedCredentials({
          orgId,
          projectId: connection.projectId,
          generatedCredentials: updatedGeneratedCredentials,
          kmsDataKeyService
        });

        const nextRotationAt = calculateNextRotationAt({
          rotateAtUtc,
          isAutoRotationEnabled,
          rotationInterval,
          rotationStatus: AppConnectionCredentialRotationStatus.Success,
          isManualRotation: options.isManualRotation ?? false,
          lastRotatedAt: now
        });

        await this.transactionRunner.run(async ({ stores: txStores, tx }) => {
          await this.updateConnectionCredentials(connectionId, updatedCredentials, txStores, tx);
          await txStores.credentialRotationStore.update(rotationId, {
            activeIndex: inactiveIndex,
            encryptedGeneratedCredentials: encryptedUpdatedGenCreds,
            rotationStatus: AppConnectionCredentialRotationStatus.Success,
            lastRotatedAt: now,
            lastRotationAttemptedAt: now,
            lastRotationJobId: options.jobId,
            nextRotationAt,
            encryptedLastRotationMessage: null
          });
        });

        // revoke old credential at inactive index after the transaction commits (best-effort)
        if (inactiveCredential) {
          try {
            logger.info(
              `credentialRotation: Revoking old credential [inactive-index=${inactiveIndex}] [rotationId=${rotationId}]`
            );
            await provider.revokeCredential(inactiveCredential, config, parsedCredentials.data);
          } catch (revokeError) {
            logger.warn(
              revokeError,
              `credentialRotation: Failed to revoke old credential [inactive-index=${inactiveIndex}] [rotationId=${rotationId}] — will retry on next cycle`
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

      const errorMessage = parseRotationErrorMessage(error);
      let encryptedMessage: Buffer | undefined;
      if (connection) {
        encryptedMessage = await encryptRotationMessage({
          orgId,
          projectId: connection.projectId,
          message: errorMessage,
          kmsDataKeyService
        });
      }

      const nextRotationAt = calculateNextRotationAt({
        rotateAtUtc,
        isAutoRotationEnabled,
        rotationInterval,
        rotationStatus: AppConnectionCredentialRotationStatus.Failed,
        isManualRotation: options.isManualRotation ?? false,
        lastRotatedAt: now
      });

      await stores.credentialRotationStore.update(rotationId, {
        rotationStatus: AppConnectionCredentialRotationStatus.Failed,
        lastRotationAttemptedAt: now,
        lastRotationJobId: options.jobId,
        ...(encryptedMessage ? { encryptedLastRotationMessage: encryptedMessage } : {}),
        nextRotationAt
      });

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
            lastRotationAttemptedAt: now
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
