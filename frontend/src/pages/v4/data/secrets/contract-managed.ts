import type { TItemMove } from "@app/helpers/secretSyncCoverage";
import type { AppConnection } from "@app/hooks/api/appConnections/enums";
import type { TAvailableAppConnection } from "@app/hooks/api/appConnections/types";
import type { TAwsHoneyTokenDeploymentOption } from "@app/hooks/api/honeyToken/types";
import type {
  TCreateHoneyTokenDTO,
  TCreateHoneyTokenResponse,
  TDeleteHoneyTokenDTO,
  THoneyTokenEvent,
  TOpenAIHoneyTokenProject,
  TRevokeHoneyTokenDTO,
  TUpdateHoneyTokenDTO
} from "@app/hooks/api/honeyTokens/types";
import type {
  TDeleteProxiedServiceDTO,
  TUpdateProxiedServiceDTO
} from "@app/hooks/api/proxiedServices/types";
import type { SecretRotation } from "@app/hooks/api/secretRotationsV2/enums";
import type {
  TCheckSecretRotationV2CredentialsDTO,
  TCreateSecretRotationV2DTO,
  TDeleteSecretRotationV2DTO,
  TMoveSecretRotationV2DTO,
  TReconcileLocalAccountRotationDTO,
  TReconcileLocalAccountRotationResponse,
  TRotateSecretRotationV2DTO,
  TSecretRotationV2,
  TUpdateSecretRotationV2DTO,
  TViewSecretRotationGeneratedCredentialsResponse
} from "@app/hooks/api/secretRotationsV2/types";
import type { SecretSync } from "@app/hooks/api/secretSyncs/enums";
import type {
  TSecretSyncRecursiveConflict,
  TSecretSyncRecursiveFolder
} from "@app/hooks/api/secretSyncs/queries";
import type {
  TCreateSecretSyncDTO,
  TDeleteSecretSyncDTO,
  TSecretSync,
  TSecretSyncOption,
  TTriggerSecretSyncImportSecretsDTO,
  TTriggerSecretSyncRemoveSecretsDTO,
  TTriggerSecretSyncSyncSecretsDTO,
  TUpdateSecretSyncDTO
} from "@app/hooks/api/secretSyncs/types";

import type { V4Mutation, V4QueryResult } from "../contract";
import type { SecretsOptionsAdapter } from "./contract-options";
import type { SyncAutomationLookups } from "./contract-sync-automation";
import type { SyncCloudLookups } from "./contract-sync-cloud";
import type { SyncDataLookups } from "./contract-sync-data";
import type { SyncDeployLookups } from "./contract-sync-deploy";
import type { SyncGitLookups } from "./contract-sync-git";
import type { SyncHostingLookups } from "./contract-sync-hosting";
import type { SyncVaultsLookups } from "./contract-sync-vaults";

export type SecretsManagedAdapter = SecretsOptionsAdapter &
  SyncCloudLookups &
  SyncDataLookups &
  SyncVaultsLookups &
  SyncGitLookups &
  SyncDeployLookups &
  SyncHostingLookups &
  SyncAutomationLookups & {
    useSecretRotationCredentials: (
      dto: { rotationId: string; type: SecretRotation },
      options?: { enabled?: boolean }
    ) => V4QueryResult<TViewSecretRotationGeneratedCredentialsResponse>;
    useCreateSecretRotation: V4Mutation<TCreateSecretRotationV2DTO, TSecretRotationV2>;
    useUpdateSecretRotation: V4Mutation<TUpdateSecretRotationV2DTO>;
    useRotateSecretRotation: V4Mutation<TRotateSecretRotationV2DTO>;
    useDeleteSecretRotation: V4Mutation<TDeleteSecretRotationV2DTO>;
    useMoveSecretRotation: V4Mutation<TMoveSecretRotationV2DTO>;
    useReconcileSecretRotation: V4Mutation<
      TReconcileLocalAccountRotationDTO,
      TReconcileLocalAccountRotationResponse
    >;
    useCheckSecretRotationCredentials: V4Mutation<TCheckSecretRotationV2CredentialsDTO>;
    useHoneyTokenCredentials: (dto: {
      honeyTokenId: string;
      projectId: string;
      enabled?: boolean;
    }) => V4QueryResult<Record<string, string>>;
    useOpenAIHoneyTokenProjects: (dto: {
      projectId: string;
      connectionId: string;
      enabled?: boolean;
    }) => V4QueryResult<TOpenAIHoneyTokenProject[]>;
    useHoneyTokenDeploymentOptions: (options?: {
      refetchOnWindowFocus?: "always";
    }) => V4QueryResult<TAwsHoneyTokenDeploymentOption[]> & { refetch: () => unknown };
    useCreateHoneyToken: V4Mutation<TCreateHoneyTokenDTO, TCreateHoneyTokenResponse>;
    useUpdateHoneyToken: V4Mutation<TUpdateHoneyTokenDTO>;
    useResetHoneyToken: V4Mutation<TRevokeHoneyTokenDTO>;
    useRevokeHoneyToken: V4Mutation<TRevokeHoneyTokenDTO>;
    useDeleteHoneyToken: V4Mutation<TDeleteHoneyTokenDTO>;
    useHoneyTokenEvents: (dto: {
      honeyTokenId: string;
      projectId: string;
      offset?: number;
      limit?: number;
      enabled?: boolean;
    }) => V4QueryResult<{ events: THoneyTokenEvent[]; totalCount: number }> & {
      refetch: () => unknown;
    };
    useUpdateProxiedService: V4Mutation<TUpdateProxiedServiceDTO>;
    useDeleteProxiedService: V4Mutation<TDeleteProxiedServiceDTO>;
    useSecretSyncs: (
      projectId: string,
      options?: { refetchInterval?: number }
    ) => V4QueryResult<TSecretSync[]>;
    useSecretSync: (destination: SecretSync, syncId: string) => V4QueryResult<TSecretSync>;
    useSecretSyncsCoveringMove: (
      projectId: string,
      moves: TItemMove[],
      options: { enabled: boolean }
    ) => V4QueryResult<TSecretSync[]> & { isLoading: boolean };
    useSecretSyncOptions: () => V4QueryResult<TSecretSyncOption[]> & { refetch: () => unknown };
    useSecretSyncDuplicate: (
      dto: {
        destination: SecretSync;
        destinationConfig: unknown;
        projectId: string;
        excludeSyncId?: string;
        connectionId?: string;
      },
      options?: { enabled?: boolean }
    ) => V4QueryResult<{ hasDuplicate: boolean; duplicateProjectId?: string }>;
    useSecretSyncRecursiveConflicts: (
      dto: {
        destination: SecretSync;
        projectId: string;
        environment?: string;
        secretPath?: string;
        keySchema?: string;
      },
      options?: { enabled?: boolean }
    ) => V4QueryResult<{
      conflicts: TSecretSyncRecursiveConflict[];
      folders: TSecretSyncRecursiveFolder[];
    }>;
    useCreateSecretSync: V4Mutation<TCreateSecretSyncDTO, TSecretSync>;
    useUpdateSecretSync: V4Mutation<TUpdateSecretSyncDTO, TSecretSync>;
    useDeleteSecretSync: V4Mutation<TDeleteSecretSyncDTO>;
    useTriggerSecretSync: V4Mutation<TTriggerSecretSyncSyncSecretsDTO>;
    useImportSecretSyncSecrets: V4Mutation<TTriggerSecretSyncImportSecretsDTO>;
    useRemoveSecretSyncSecrets: V4Mutation<TTriggerSecretSyncRemoveSecretsDTO>;
    useSyncConnections: (
      app: AppConnection,
      projectId: string,
      options?: { enabled?: boolean }
    ) => V4QueryResult<TAvailableAppConnection[]>;
  };
