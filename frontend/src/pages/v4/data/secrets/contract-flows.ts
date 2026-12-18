import type { FolderMoveBlockedDestination } from "@app/hooks/api/dashboard/queries";
import type {
  FolderMoveBlockingType,
  TFolderMoveDestinationCheck
} from "@app/hooks/api/dashboard/types";
import type {
  TCreateDynamicSecretDTO,
  TDeleteDynamicSecretDTO,
  TDetailsDynamicSecretDTO,
  TDynamicSecretDetails,
  TUpdateDynamicSecretDTO
} from "@app/hooks/api/dynamicSecret/types";
import type {
  TCreateDynamicSecretLeaseDTO,
  TDynamicSecretLease,
  TListDynamicSecretLeaseDTO,
  TRenewDynamicSecretLeaseDTO,
  TRevokeDynamicSecretLeaseDTO
} from "@app/hooks/api/dynamicSecretLease/types";
import type {
  TAuthorizeDynamicSecretOAuthConnectionDTO,
  TCompleteDynamicSecretOAuthCallbackDTO,
  TCompleteDynamicSecretOAuthCallbackResponse,
  TDeleteDynamicSecretOAuthConnectionDTO,
  TDeleteDynamicSecretOAuthConnectionResponse,
  TDynamicSecretOAuthConnectionListItem,
  TListDynamicSecretOAuthConnectionsDTO
} from "@app/hooks/api/dynamicSecretOAuthConnection/types";
import type { DeleteEnvironmentDTO } from "@app/hooks/api/projects/types";
import type {
  CreateReminderDTO,
  DeleteReminderDTO,
  Reminder
} from "@app/hooks/api/reminders/types";
import type {
  TMoveFolderDTO,
  TMoveFolderResponse,
  TProjectEnvironmentsFolders
} from "@app/hooks/api/secretFolders/types";
import type {
  TCreateSecretImportDTO,
  TDeleteSecretImportDTO,
  TUpdateSecretImportDTO,
  TResyncSecretReplicationDTO
} from "@app/hooks/api/secretImports/types";
import type { PendingChanges } from "@app/hooks/api/secrets/pendingChanges";
import type {
  GetSecretVersionsDTO,
  SecretAccessListEntry,
  SecretAccessListGroupEntry,
  SecretV3RawSanitized,
  SecretVersions,
  TGetSecretAccessListDTO,
  TGetSecretVersionValue,
  TCreateCommitResponse,
  TCreateSecretBatchDTO,
  TGetProjectSecretsDTO,
  TMoveSecretsDTO,
  TUpdateSecretBatchDTO
} from "@app/hooks/api/secrets/types";
import type {
  TCreatedSharedSecret,
  TCreateSharedSecretRequest
} from "@app/hooks/api/secretSharing/types";

import type { V4Mutation, V4QueryResult } from "../contract";
import type { SecretsAccessAdapter } from "./contract-access";
import type { SecretsCommitsAdapter } from "./contract-commits";
import type { SecretsManagedAdapter } from "./contract-managed";

export type FoldersMoveEligibility = {
  isChecking: boolean;
  canMove: boolean;
  blockedFolders: {
    folderName: string;
    blockingType?: FolderMoveBlockingType;
    blockingPath?: string;
  }[];
  foldersWithRbacPolicies: string[];
};

export type FoldersMoveDestinationEligibility = {
  isChecking: boolean;
  isDestinationBlocked: boolean;
  blockedDestinations: FolderMoveBlockedDestination[];
  hasError: boolean;
};

export type TCreateCommitDTO = {
  projectId: string;
  environment: string;
  secretPath: string;
  pendingChanges: PendingChanges;
  message: string;
};

export type TSecretAccessList = {
  groups: SecretAccessListGroupEntry[];
  identities: SecretAccessListEntry[];
  users: SecretAccessListEntry[];
};
type SecretScopedMutation<TVariables, TData> = (secretId: string) => {
  mutateAsync: (variables: TVariables) => Promise<TData>;
  isPending: boolean;
};

export type SecretsFlowsAdapter = SecretsManagedAdapter &
  SecretsCommitsAdapter &
  SecretsAccessAdapter & {
    useDynamicSecretDetails: (
      dto: TDetailsDynamicSecretDTO
    ) => V4QueryResult<TDynamicSecretDetails>;
    useCreateDynamicSecret: V4Mutation<TCreateDynamicSecretDTO>;
    useUpdateDynamicSecret: V4Mutation<TUpdateDynamicSecretDTO>;
    useDeleteDynamicSecret: V4Mutation<TDeleteDynamicSecretDTO>;
    useSshCaPublicKey: (dto: {
      dynamicSecretId: string;
      enabled?: boolean;
    }) => V4QueryResult<string>;
    useSshCaSetupCommand: (dynamicSecretId: string) => string;
    useDynamicSecretLeases: (
      dto: TListDynamicSecretLeaseDTO
    ) => V4QueryResult<TDynamicSecretLease[]>;
    useCreateDynamicSecretLease: V4Mutation<
      TCreateDynamicSecretLeaseDTO,
      { lease: TDynamicSecretLease; data: unknown }
    >;
    useRenewDynamicSecretLease: V4Mutation<TRenewDynamicSecretLeaseDTO>;
    useRevokeDynamicSecretLease: V4Mutation<TRevokeDynamicSecretLeaseDTO>;
    useDynamicSecretOAuthConnections: (
      dto: TListDynamicSecretOAuthConnectionsDTO & { enabled?: boolean }
    ) => V4QueryResult<{
      connections: TDynamicSecretOAuthConnectionListItem[];
      totalCount: number;
    }> & { refetch: () => Promise<unknown> };
    useAuthorizeDynamicSecretOAuthConnection: V4Mutation<
      TAuthorizeDynamicSecretOAuthConnectionDTO,
      { authorizationUrl: string }
    >;
    useCompleteDynamicSecretOAuthCallback: V4Mutation<
      TCompleteDynamicSecretOAuthCallbackDTO,
      TCompleteDynamicSecretOAuthCallbackResponse
    >;
    useDeleteDynamicSecretOAuthConnection: V4Mutation<
      TDeleteDynamicSecretOAuthConnectionDTO,
      TDeleteDynamicSecretOAuthConnectionResponse
    >;
    useSecretVersions: (dto: GetSecretVersionsDTO) => V4QueryResult<SecretVersions[]>;
    useSecretVersionValue: (
      dto: TGetSecretVersionValue,
      options?: { enabled?: boolean }
    ) => V4QueryResult<string> & { refetch: () => Promise<unknown> };
    useRedactSecretVersion: V4Mutation<{ versionId: string; secretId: string }>;
    useSecretAccessList: (dto: TGetSecretAccessListDTO) => V4QueryResult<TSecretAccessList>;
    useCreateSharedSecret: V4Mutation<TCreateSharedSecretRequest, TCreatedSharedSecret>;
    useCreateReminder: SecretScopedMutation<CreateReminderDTO, Reminder>;
    useDeleteReminder: SecretScopedMutation<DeleteReminderDTO, Reminder>;
    useProjectFolders: (projectId: string) => V4QueryResult<TProjectEnvironmentsFolders>;
    useSecretsAt: (
      dto: TGetProjectSecretsDTO & { options?: { enabled?: boolean } }
    ) => V4QueryResult<SecretV3RawSanitized[]>;
    useSecretsBelow: (dto: {
      projectId: string;
      environment: string;
      enabled?: boolean;
    }) => V4QueryResult<Record<string, SecretV3RawSanitized[]>>;
    useFetchSecretsAt: () => (dto: TGetProjectSecretsDTO) => Promise<SecretV3RawSanitized[]>;
    useCreateSecretBatch: V4Mutation<TCreateSecretBatchDTO>;
    useUpdateSecretBatch: V4Mutation<TUpdateSecretBatchDTO>;
    useMoveSecrets: V4Mutation<
      TMoveSecretsDTO,
      { isSourceUpdated: boolean; isDestinationUpdated: boolean }
    >;
    useMoveFolder: V4Mutation<TMoveFolderDTO, TMoveFolderResponse>;
    useFoldersMoveEligibility: (folderIds: string[], enabled?: boolean) => FoldersMoveEligibility;
    useFoldersMoveDestinationEligibility: (
      checks: TFolderMoveDestinationCheck[]
    ) => FoldersMoveDestinationEligibility;
    useCreateCommit: V4Mutation<TCreateCommitDTO, TCreateCommitResponse>;
    useDeleteEnvironment: V4Mutation<DeleteEnvironmentDTO>;
    useCreateSecretImport: V4Mutation<TCreateSecretImportDTO>;
    useUpdateSecretImport: V4Mutation<TUpdateSecretImportDTO>;
    useDeleteSecretImport: V4Mutation<TDeleteSecretImportDTO>;
    useResyncSecretImport: V4Mutation<TResyncSecretReplicationDTO>;
  };
