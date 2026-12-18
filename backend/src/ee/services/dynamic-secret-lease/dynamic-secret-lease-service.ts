import RE2 from "re2";

import type { TActorContext } from "@app/domains/lib/actor-context";
import { KmsDataKey, TKmsDataKeyService } from "@app/domains/platform/kms-core/ce/module";
import { PlanFeature, TLicenseService } from "@app/domains/platform/license/ce/module";
import { TIdentityService } from "@app/domains/platform/machine-identities/ce/module";
import { ProjectPermissionDynamicSecretActions, ProjectPermissionSub } from "@app/domains/platform/projects/ce/module";
import { TSecretsPermission, TSecretsPermissionService } from "@app/domains/secrets-manager/secrets/ce/module";
import { ActorType } from "@app/lib/auth/actor-types";
import { getConfig } from "@app/lib/config/env";
import { BadRequestError, NotFoundError } from "@app/lib/errors";
import { logger } from "@app/lib/logger";
import { ms } from "@app/lib/ms";
import { requestMemoKeys } from "@app/lib/request-context/memo-keys";
import { requestMemoize } from "@app/lib/request-context/request-memoizer";
import {
  recordDynamicSecretRevocationOutcomeMetric,
  recordDynamicSecretUnrecordedCredentialMetric
} from "@app/lib/telemetry/metrics";
import { TProjectDALFactory } from "@app/services/project/project-dal";
import { TSecretFolderDALFactory } from "@app/services/secret-folder/secret-folder-dal";
import { SecretValidationRuleType } from "@app/services/secret-validation-rule/secret-validation-rule-enums";
import { convertDynamicSecretProviderToValidationRuleProvider } from "@app/services/secret-validation-rule/secret-validation-rule-fns";
import { TSecretValidationRuleServiceFactory } from "@app/services/secret-validation-rule/secret-validation-rule-service";
import { TUserDALFactory } from "@app/services/user/user-dal";

import { TDynamicSecretOAuthConnectionDALFactory } from "../dynamic-secret-oauth-connection/dynamic-secret-oauth-connection-dal";
import { TDynamicSecretDALFactory } from "../dynamic-secret/dynamic-secret-dal";
import { DynamicSecretProviders, TDynamicProviderFns } from "../dynamic-secret/providers/models";
import { toSafeUsername } from "../dynamic-secret/providers/templateUtils";
import { TDynamicSecretLeaseDALFactory } from "./dynamic-secret-lease-dal";
import {
  decryptLeaseData,
  pickPersistedLeaseData,
  recordDynamicSecretRevocationResult
} from "./dynamic-secret-lease-fns";
import { TDynamicSecretLeaseQueueServiceFactory } from "./dynamic-secret-lease-queue";
import {
  DynamicSecretLeaseStatus,
  TDynamicSecretLeaseConfig,
  TDynamicSecretLeaseServiceFactory
} from "./dynamic-secret-lease-types";

type TDynamicSecretLeaseServiceFactoryDep = {
  dynamicSecretLeaseDAL: TDynamicSecretLeaseDALFactory;
  dynamicSecretDAL: Pick<TDynamicSecretDALFactory, "findOne" | "update">;
  dynamicSecretProviders: Record<DynamicSecretProviders, TDynamicProviderFns>;
  dynamicSecretQueueService: TDynamicSecretLeaseQueueServiceFactory;
  licenseService: TLicenseService;
  folderDAL: Pick<TSecretFolderDALFactory, "findBySecretPath">;
  secretsPermissionService: TSecretsPermissionService;
  projectDAL: Pick<TProjectDALFactory, "findProjectBySlug">;
  kmsDataKeyService: TKmsDataKeyService;
  userDAL: Pick<TUserDALFactory, "findById">;
  machineIdentityService: Pick<TIdentityService, "findById">;
  secretValidationRuleService: Pick<TSecretValidationRuleServiceFactory, "findConstraintsForGeneratedSecret">;
  dynamicSecretOAuthConnectionDAL: Pick<TDynamicSecretOAuthConnectionDALFactory, "findOne">;
};

export const dynamicSecretLeaseServiceFactory = ({
  dynamicSecretLeaseDAL,
  dynamicSecretProviders,
  dynamicSecretDAL,
  folderDAL,
  secretsPermissionService,
  dynamicSecretQueueService,
  projectDAL,
  licenseService,
  kmsDataKeyService,
  userDAL,
  machineIdentityService,
  secretValidationRuleService,
  dynamicSecretOAuthConnectionDAL
}: TDynamicSecretLeaseServiceFactoryDep): TDynamicSecretLeaseServiceFactory => {
  const extractEmailUsername = (email: string) => {
    const regex = new RE2(/^([^@]+)/);
    const match = email.match(regex);
    return match ? match[1] : email;
  };

  const connectionIdOf = (lease: { config?: unknown }) =>
    (lease.config as TDynamicSecretLeaseConfig | null)?.connectionId;

  // A lease with a connection holds one user's OAuth token, so only those who can manage user credentials see or act
  // on every such lease; anyone else only on the ones from their own connection. Other leases are visible to anyone
  // who can lease.
  const $leaseVisibility = async (
    leases: { config?: unknown }[],
    {
      dynamicSecret,
      permission,
      actor,
      environment,
      secretPath
    }: {
      dynamicSecret: { id: string; metadata?: { key: string; value: string }[] };
      permission: TSecretsPermission["permission"];
      actor: TActorContext;
      environment: string;
      secretPath: string;
    }
  ): Promise<(lease: { config?: unknown }) => boolean> => {
    if (
      !leases.some(connectionIdOf) ||
      permission.can({
        action: ProjectPermissionDynamicSecretActions.ManageUserCredentials,
        subject: ProjectPermissionSub.DynamicSecrets,
        fields: { environment, secretPath, metadata: dynamicSecret.metadata }
      })
    )
      return () => true;

    const ownConnection =
      actor.principal.type === ActorType.USER
        ? await dynamicSecretOAuthConnectionDAL.findOne({
            dynamicSecretId: dynamicSecret.id,
            userId: actor.principal.id
          })
        : undefined;
    return (lease) => {
      const connectionId = connectionIdOf(lease);
      return !connectionId || connectionId === ownConnection?.id;
    };
  };

  const $assertLeaseVisible = async (
    lease: { id: string; config?: unknown },
    context: Parameters<typeof $leaseVisibility>[1]
  ) => {
    const isVisible = await $leaseVisibility([lease], context);
    if (!isVisible(lease)) throw new NotFoundError({ message: `Dynamic secret lease with ID '${lease.id}' not found` });
  };

  const create: TDynamicSecretLeaseServiceFactory["create"] = async ({
    environmentSlug,
    path,
    name,
    projectSlug,
    actor,
    ttl,
    config: requestedConfig
  }) => {
    // connectionId decides who can see the lease ($leaseVisibility), so only a provider may set it
    const config: typeof requestedConfig = requestedConfig && { ...requestedConfig, connectionId: undefined };
    const appCfg = getConfig();
    const project = await projectDAL.findProjectBySlug(projectSlug, actor.org.id);
    if (!project) throw new NotFoundError({ message: `Project with slug '${projectSlug}' not found` });

    const projectId = project.id;
    const { permission } = await secretsPermissionService.getSecretsPermission({ actor, projectId });

    const plan = await licenseService.getPlan(actor.org.id);
    if (!plan?.has(PlanFeature.DynamicSecret)) {
      throw new BadRequestError({
        message: "Failed to create lease due to plan restriction. Upgrade plan to create dynamic secret."
      });
    }

    const folder = await folderDAL.findBySecretPath(projectId, environmentSlug, path);
    if (!folder)
      throw new NotFoundError({
        message: `Folder with path '${path}' in environment with slug '${environmentSlug}' not found`
      });

    const dynamicSecretCfg = await dynamicSecretDAL.findOne({ name, folderId: folder.id });
    if (!dynamicSecretCfg)
      throw new NotFoundError({
        message: `Dynamic secret with name '${name}' in folder with path '${path}' not found`
      });

    permission.assert({
      action: ProjectPermissionDynamicSecretActions.Lease,
      subject: ProjectPermissionSub.DynamicSecrets,
      fields: {
        environment: environmentSlug,
        secretPath: path,
        metadata: dynamicSecretCfg.metadata
      }
    });

    const totalLeasesTaken = await dynamicSecretLeaseDAL.countLeasesForDynamicSecret(dynamicSecretCfg.id);
    if (totalLeasesTaken >= appCfg.MAX_LEASE_LIMIT)
      throw new BadRequestError({ message: `Max lease limit reached. Limit: ${appCfg.MAX_LEASE_LIMIT}` });

    const selectedProvider = dynamicSecretProviders[dynamicSecretCfg.type as DynamicSecretProviders];

    const { encryptor: secretManagerEncryptor, decryptor: secretManagerDecryptor } =
      await kmsDataKeyService.createCipherPairWithDataKey({
        type: KmsDataKey.SecretManager,
        projectId
      });

    const decryptedStoredInput = JSON.parse(
      secretManagerDecryptor({ cipherTextBlob: Buffer.from(dynamicSecretCfg.encryptedInput) }).toString()
    ) as object;

    const selectedTTL = ttl || dynamicSecretCfg.defaultTTL;
    const { maxTTL } = dynamicSecretCfg;
    const expireAt = new Date(new Date().getTime() + ms(selectedTTL));
    if (maxTTL) {
      const maxExpiryDate = new Date(new Date().getTime() + ms(maxTTL));
      if (expireAt > maxExpiryDate) throw new BadRequestError({ message: "TTL cannot be larger than max TTL" });
    }

    let result;
    try {
      const identity: { name: string } = { name: "" };
      if (actor.principal.type === ActorType.USER) {
        const user = await requestMemoize(requestMemoKeys.userFindById(actor.principal.id), () =>
          userDAL.findById(actor.principal.id)
        );
        if (user) {
          identity.name = toSafeUsername(extractEmailUsername(user.username));
        }
      } else if (actor.principal.type === ActorType.IDENTITY) {
        const machineIdentity = await requestMemoize(requestMemoKeys.identityFindById(actor.principal.id), async () =>
          (await machineIdentityService.findById(actor.principal.id))?.toJSON()
        );
        if (machineIdentity) {
          identity.name = toSafeUsername(machineIdentity.name);
        }
      }
      const ruleProvider = convertDynamicSecretProviderToValidationRuleProvider(
        dynamicSecretCfg.type as DynamicSecretProviders
      );

      let passwordValidation;
      if (ruleProvider) {
        const matched = await secretValidationRuleService.findConstraintsForGeneratedSecret({
          projectId,
          envId: folder.envId,
          secretPath: path,
          type: SecretValidationRuleType.DynamicSecrets,
          provider: ruleProvider
        });
        if (matched.ruleNames.length) {
          passwordValidation = matched;
        }
      }

      result = await selectedProvider.create({
        inputs: decryptedStoredInput,
        expireAt: expireAt.getTime(),
        usernameTemplate: dynamicSecretCfg.usernameTemplate,
        identity,
        dynamicSecret: dynamicSecretCfg,
        metadata: {
          projectId,
          passwordValidation,
          actor: { type: actor.principal.type, id: actor.principal.id }
        },
        config
      });
    } catch (error: unknown) {
      if (error && typeof error === "object" && error !== null && "sqlMessage" in error) {
        throw new BadRequestError({ message: error.sqlMessage as string });
      }
      throw error;
    }
    const { entityId, data } = result;
    const leaseConfig = result.config ?? config;

    const leaseData = selectedProvider.persistedLeaseFields?.length
      ? pickPersistedLeaseData(data, selectedProvider.persistedLeaseFields)
      : undefined;
    const encryptedLeaseData = leaseData
      ? secretManagerEncryptor({ plainText: Buffer.from(JSON.stringify(leaseData)) }).cipherTextBlob
      : undefined;

    let dynamicSecretLease;
    try {
      dynamicSecretLease = await dynamicSecretLeaseDAL.create({
        expireAt,
        version: 1,
        dynamicSecretId: dynamicSecretCfg.id,
        externalEntityId: entityId,
        config: leaseConfig,
        encryptedLeaseData
      });
    } catch (error) {
      // the credential already exists upstream; without a lease row nothing would ever revoke it
      await selectedProvider
        .revoke(decryptedStoredInput, entityId, { projectId, leaseData }, leaseConfig)
        .catch((revokeError: Error) => {
          recordDynamicSecretUnrecordedCredentialMetric({ provider: dynamicSecretCfg.type });
          logger.error(
            revokeError,
            `Failed to revoke credential after lease insert failed [dynamicSecretId=${dynamicSecretCfg.id}] [provider=${dynamicSecretCfg.type}]`
          );
        });
      throw error;
    }

    await dynamicSecretQueueService.setLeaseRevocation(dynamicSecretLease.id, dynamicSecretCfg.id, expireAt);
    return {
      lease: dynamicSecretLease,
      dynamicSecret: dynamicSecretCfg,
      data,
      projectId,
      environment: environmentSlug,
      secretPath: path
    };
  };

  const renewLease: TDynamicSecretLeaseServiceFactory["renewLease"] = async ({
    ttl,
    actor,
    projectSlug,
    path,
    environmentSlug,
    leaseId
  }) => {
    const project = await projectDAL.findProjectBySlug(projectSlug, actor.org.id);
    if (!project) throw new NotFoundError({ message: `Project with slug '${projectSlug}' not found` });

    const projectId = project.id;
    const { permission } = await secretsPermissionService.getSecretsPermission({ actor, projectId });

    const { decryptor: secretManagerDecryptor } = await kmsDataKeyService.createCipherPairWithDataKey({
      type: KmsDataKey.SecretManager,
      projectId
    });

    const plan = await licenseService.getPlan(actor.org.id);
    if (!plan?.has(PlanFeature.DynamicSecret)) {
      throw new BadRequestError({
        message: "Failed to renew lease due to plan restriction. Upgrade plan to create dynamic secret."
      });
    }

    const folder = await folderDAL.findBySecretPath(projectId, environmentSlug, path);
    if (!folder)
      throw new NotFoundError({
        message: `Folder with path '${path}' in environment with slug '${environmentSlug}' not found`
      });

    const dynamicSecretLease = await dynamicSecretLeaseDAL.findById(leaseId);
    if (!dynamicSecretLease || dynamicSecretLease.dynamicSecret.folderId !== folder.id) {
      throw new NotFoundError({ message: `Dynamic secret lease with ID '${leaseId}' not found` });
    }

    const dynamicSecretCfg = await dynamicSecretDAL.findOne({
      id: dynamicSecretLease.dynamicSecretId,
      folderId: folder.id
    });

    if (!dynamicSecretCfg)
      throw new NotFoundError({
        message: `Dynamic secret with ID '${dynamicSecretLease.dynamicSecretId}' not found`
      });

    permission.assert({
      action: ProjectPermissionDynamicSecretActions.Lease,
      subject: ProjectPermissionSub.DynamicSecrets,
      fields: {
        environment: environmentSlug,
        secretPath: path,
        metadata: dynamicSecretCfg.metadata
      }
    });
    await $assertLeaseVisible(dynamicSecretLease, {
      dynamicSecret: dynamicSecretCfg,
      permission,
      actor,
      environment: environmentSlug,
      secretPath: path
    });

    const selectedProvider = dynamicSecretProviders[dynamicSecretCfg.type as DynamicSecretProviders];
    const decryptedStoredInput = JSON.parse(
      secretManagerDecryptor({ cipherTextBlob: Buffer.from(dynamicSecretCfg.encryptedInput) }).toString()
    ) as object;

    const selectedTTL = ttl || dynamicSecretCfg.defaultTTL;
    const { maxTTL } = dynamicSecretCfg;
    const expireAt = new Date(dynamicSecretLease.expireAt.getTime() + ms(selectedTTL));
    if (maxTTL) {
      const maxExpiryDate = new Date(dynamicSecretLease.createdAt.getTime() + ms(maxTTL));
      if (expireAt > maxExpiryDate)
        throw new BadRequestError({
          message: "The requested renewal would exceed the maximum allowed lease duration. Please choose a shorter TTL"
        });
    }

    const { entityId } = await selectedProvider.renew(
      decryptedStoredInput,
      dynamicSecretLease.externalEntityId,
      expireAt.getTime(),
      { projectId }
    );

    await dynamicSecretQueueService.unsetLeaseRevocation(dynamicSecretLease.id);
    await dynamicSecretQueueService.unsetRestoredLeaseRevocation(dynamicSecretLease.id);
    await dynamicSecretQueueService.setLeaseRevocation(dynamicSecretLease.id, dynamicSecretCfg.id, expireAt);
    const updatedDynamicSecretLease = await dynamicSecretLeaseDAL.updateById(dynamicSecretLease.id, {
      expireAt,
      externalEntityId: entityId
    });
    return {
      lease: updatedDynamicSecretLease,
      dynamicSecret: dynamicSecretCfg,
      projectId,
      environment: environmentSlug,
      secretPath: path
    };
  };

  const revokeLease: TDynamicSecretLeaseServiceFactory["revokeLease"] = async ({
    leaseId,
    environmentSlug,
    path,
    projectSlug,
    actor,
    isForced
  }) => {
    const project = await projectDAL.findProjectBySlug(projectSlug, actor.org.id);
    if (!project) throw new NotFoundError({ message: `Project with slug '${projectSlug}' not found` });

    const projectId = project.id;
    const { permission } = await secretsPermissionService.getSecretsPermission({ actor, projectId });

    const { decryptor: secretManagerDecryptor } = await kmsDataKeyService.createCipherPairWithDataKey({
      type: KmsDataKey.SecretManager,
      projectId
    });

    const folder = await folderDAL.findBySecretPath(projectId, environmentSlug, path);
    if (!folder)
      throw new NotFoundError({
        message: `Folder with path '${path}' in environment with slug '${environmentSlug}' not found`
      });

    const dynamicSecretLease = await dynamicSecretLeaseDAL.findById(leaseId);
    if (!dynamicSecretLease || dynamicSecretLease.dynamicSecret.folderId !== folder.id)
      throw new NotFoundError({ message: `Dynamic secret lease with ID '${leaseId}' not found` });

    const dynamicSecretCfg = await dynamicSecretDAL.findOne({
      id: dynamicSecretLease.dynamicSecretId,
      folderId: folder.id
    });

    if (!dynamicSecretCfg)
      throw new NotFoundError({
        message: `Dynamic secret with ID '${dynamicSecretLease.dynamicSecretId}' not found`
      });

    permission.assert({
      action: ProjectPermissionDynamicSecretActions.Lease,
      subject: ProjectPermissionSub.DynamicSecrets,
      fields: {
        environment: environmentSlug,
        secretPath: path,
        metadata: dynamicSecretCfg.metadata
      }
    });
    await $assertLeaseVisible(dynamicSecretLease, {
      dynamicSecret: dynamicSecretCfg,
      permission,
      actor,
      environment: environmentSlug,
      secretPath: path
    });

    const selectedProvider = dynamicSecretProviders[dynamicSecretCfg.type as DynamicSecretProviders];
    const decryptedStoredInput = JSON.parse(
      secretManagerDecryptor({ cipherTextBlob: Buffer.from(dynamicSecretCfg.encryptedInput) }).toString()
    ) as object;

    let isRevokeErrorSwallowed = false;
    const revokeResponse = await selectedProvider
      .revoke(
        decryptedStoredInput,
        dynamicSecretLease.externalEntityId,
        { projectId, leaseData: decryptLeaseData(secretManagerDecryptor, dynamicSecretLease.encryptedLeaseData) },
        dynamicSecretLease.config as TDynamicSecretLeaseConfig
      )
      .catch(async (err) => {
        // only propogate this error if forced is false
        if (!isForced) return { error: err as Error };
        isRevokeErrorSwallowed = true;
      });

    // A forced revoke that failed upstream is the user discarding the lease, not a revocation result.
    if (!isRevokeErrorSwallowed) {
      recordDynamicSecretRevocationOutcomeMetric({
        provider: dynamicSecretCfg.type,
        trigger: "manual",
        outcome: (revokeResponse as { error?: Error })?.error ? "failure" : "success",
        attemptsExhausted: true
      });
    }

    if ((revokeResponse as { error?: Error })?.error) {
      const { error } = revokeResponse as { error?: Error };
      logger.error(error?.message, "Failed to revoke lease");
      const updatedDynamicSecretLease = await dynamicSecretLeaseDAL.updateById(dynamicSecretLease.id, {
        status: DynamicSecretLeaseStatus.FailedDeletion,
        statusDetails: error?.message?.slice(0, 255)
      });
      // queue a job to retry the revocation at a later time
      await dynamicSecretQueueService.queueFailedRevocation(dynamicSecretLease.id, dynamicSecretCfg.id);
      return {
        lease: updatedDynamicSecretLease,
        dynamicSecret: dynamicSecretCfg,
        projectId,
        environment: environmentSlug,
        secretPath: path
      };
    }

    if (!isRevokeErrorSwallowed) {
      await recordDynamicSecretRevocationResult({
        dynamicSecretDAL,
        dynamicSecretId: dynamicSecretCfg.id,
        provider: dynamicSecretCfg.type,
        isRevoked: true,
        wasFailing: dynamicSecretCfg.revocationFailing
      });
    }

    await dynamicSecretQueueService.unsetLeaseRevocation(dynamicSecretLease.id);
    const deletedDynamicSecretLease = await dynamicSecretLeaseDAL.deleteById(dynamicSecretLease.id);
    return {
      lease: deletedDynamicSecretLease,
      dynamicSecret: dynamicSecretCfg,
      projectId,
      environment: environmentSlug,
      secretPath: path
    };
  };

  const listLeases: TDynamicSecretLeaseServiceFactory["listLeases"] = async ({
    path,
    name,
    actor,
    projectSlug,
    environmentSlug
  }) => {
    const project = await projectDAL.findProjectBySlug(projectSlug, actor.org.id);
    if (!project) throw new NotFoundError({ message: `Project with slug '${projectSlug}' not found` });

    const projectId = project.id;
    const { permission } = await secretsPermissionService.getSecretsPermission({ actor, projectId });

    const folder = await folderDAL.findBySecretPath(projectId, environmentSlug, path);
    if (!folder)
      throw new NotFoundError({
        message: `Folder with path '${path}' in environment with slug '${environmentSlug}' not found`
      });

    const dynamicSecretCfg = await dynamicSecretDAL.findOne({ name, folderId: folder.id });
    if (!dynamicSecretCfg)
      throw new NotFoundError({
        message: `Dynamic secret with name '${name}' in folder with path '${path}' not found`
      });

    permission.assert({
      action: ProjectPermissionDynamicSecretActions.Lease,
      subject: ProjectPermissionSub.DynamicSecrets,
      fields: {
        environment: environmentSlug,
        secretPath: path,
        metadata: dynamicSecretCfg.metadata
      }
    });
    const dynamicSecretLeases = await dynamicSecretLeaseDAL.find({ dynamicSecretId: dynamicSecretCfg.id });
    const isLeaseVisible = await $leaseVisibility(dynamicSecretLeases, {
      dynamicSecret: dynamicSecretCfg,
      permission,
      actor,
      environment: environmentSlug,
      secretPath: path
    });
    return {
      leases: dynamicSecretLeases.filter(isLeaseVisible),
      dynamicSecret: dynamicSecretCfg,
      projectId,
      environment: environmentSlug,
      secretPath: path
    };
  };

  const getLeaseDetails: TDynamicSecretLeaseServiceFactory["getLeaseDetails"] = async ({
    projectSlug,
    path,
    environmentSlug,
    actor,
    leaseId
  }) => {
    const project = await projectDAL.findProjectBySlug(projectSlug, actor.org.id);
    if (!project) throw new NotFoundError({ message: `Project with slug '${projectSlug}' not found` });

    const projectId = project.id;
    const { permission } = await secretsPermissionService.getSecretsPermission({ actor, projectId });

    const folder = await folderDAL.findBySecretPath(projectId, environmentSlug, path);
    if (!folder) throw new NotFoundError({ message: `Folder with path '${path}' not found` });

    const dynamicSecretLease = await dynamicSecretLeaseDAL.findById(leaseId);
    if (!dynamicSecretLease)
      throw new NotFoundError({ message: `Dynamic secret lease with ID '${leaseId}' not found` });

    const dynamicSecretCfg = await dynamicSecretDAL.findOne({
      id: dynamicSecretLease.dynamicSecretId,
      folderId: folder.id
    });

    if (!dynamicSecretCfg)
      throw new NotFoundError({
        message: `Dynamic secret with ID '${dynamicSecretLease.dynamicSecretId}' not found`
      });

    permission.assert({
      action: ProjectPermissionDynamicSecretActions.Lease,
      subject: ProjectPermissionSub.DynamicSecrets,
      fields: {
        environment: environmentSlug,
        secretPath: path,
        metadata: dynamicSecretCfg.metadata
      }
    });
    await $assertLeaseVisible(dynamicSecretLease, {
      dynamicSecret: dynamicSecretCfg,
      permission,
      actor,
      environment: environmentSlug,
      secretPath: path
    });

    return {
      lease: dynamicSecretLease,
      dynamicSecret: dynamicSecretCfg,
      projectId,
      environment: environmentSlug,
      secretPath: path
    };
  };

  return {
    create,
    listLeases,
    revokeLease,
    renewLease,
    getLeaseDetails
  };
};
