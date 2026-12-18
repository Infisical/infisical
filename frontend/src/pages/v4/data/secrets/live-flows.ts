import { useQueryClient } from "@tanstack/react-query";
import { isAxiosError } from "axios";

import {
  useGetFoldersMoveDestinationEligibility,
  useGetFoldersMoveEligibility
} from "@app/hooks/api/dashboard/queries";
import {
  useCreateDynamicSecret,
  useDeleteDynamicSecret,
  useUpdateDynamicSecret
} from "@app/hooks/api/dynamicSecret/mutation";
import {
  useGetDynamicSecretDetails,
  useGetSshCaPublicKey
} from "@app/hooks/api/dynamicSecret/queries";
import {
  useCreateDynamicSecretLease,
  useRenewDynamicSecretLease,
  useRevokeDynamicSecretLease
} from "@app/hooks/api/dynamicSecretLease/mutation";
import { useGetDynamicSecretLeases } from "@app/hooks/api/dynamicSecretLease/queries";
import { useDeleteWsEnvironment } from "@app/hooks/api/projects/queries";
import { getAuthToken } from "@app/hooks/api/reactQuery";
import {
  createReminderIfAbsent,
  reminderKeys,
  useCreateReminder,
  useDeleteReminder
} from "@app/hooks/api/reminders/queries";
import {
  useListProjectEnvironmentsFolders,
  useMoveFolder
} from "@app/hooks/api/secretFolders/queries";
import {
  useCreateSecretImport,
  useDeleteSecretImport,
  useResyncSecretReplication,
  useUpdateSecretImport
} from "@app/hooks/api/secretImports/mutation";
import {
  useCreateCommit,
  useCreateSecretBatch,
  useMoveSecrets,
  useRedactSecretValue,
  useUpdateSecretBatch
} from "@app/hooks/api/secrets/mutations";
import {
  fetchProjectSecrets,
  mergePersonalSecrets,
  useGetProjectSecrets,
  useGetProjectSecretsBelow,
  useGetSecretAccessList,
  useGetSecretVersion,
  useGetSecretVersionValue
} from "@app/hooks/api/secrets/queries";
import { useCreateSharedSecret } from "@app/hooks/api/secretSharing/mutations";
import { ApiErrorTypes } from "@app/hooks/api/types";

import { withMutationMeta } from "../contract";
import type { SecretsFlowsAdapter } from "./contract-flows";
import { secretsAccessLive } from "./live-access";
import { secretsCommitsLive } from "./live-commits";
import { secretsManagedLive } from "./live-managed";

export const secretsFlowsLive: SecretsFlowsAdapter = {
  ...secretsManagedLive,
  ...secretsCommitsLive,
  ...secretsAccessLive,
  useDynamicSecretDetails: useGetDynamicSecretDetails,
  useCreateDynamicSecret,
  useUpdateDynamicSecret,
  useDeleteDynamicSecret,
  useSshCaPublicKey: useGetSshCaPublicKey,
  useSshCaSetupCommand: (dynamicSecretId) =>
    `curl -H "Authorization: Bearer ${getAuthToken()}" "${window.location.origin}/api/v1/dynamic-secrets/ssh-ca-setup/${dynamicSecretId}" | sudo bash`,
  useDynamicSecretLeases: useGetDynamicSecretLeases,
  useCreateDynamicSecretLease,
  useRenewDynamicSecretLease,
  useRevokeDynamicSecretLease,
  useSecretVersions: useGetSecretVersion,
  useSecretVersionValue: useGetSecretVersionValue,
  useRedactSecretVersion: useRedactSecretValue,
  useSecretAccessList: useGetSecretAccessList,
  useCreateSharedSecret,
  useCreateReminder,
  useDeleteReminder,
  useAddReminderIfAbsent: () => {
    const queryClient = useQueryClient();
    return async (dto) => {
      try {
        await createReminderIfAbsent(dto);
      } catch (error) {
        if (isAxiosError(error) && error.response?.data?.error === ApiErrorTypes.ConflictError)
          return "exists";
        if (isAxiosError(error) && error.response?.data?.error === "Not Found")
          throw new Error(
            "This server can't add reminders across environments yet. Try again later."
          );
        throw error;
      }
      await queryClient.invalidateQueries({ queryKey: reminderKeys.getReminder(dto.secretId) });
      return "created";
    };
  },
  useProjectFolders: useListProjectEnvironmentsFolders,
  useSecretsAt: useGetProjectSecrets,
  useSecretsBelow: useGetProjectSecretsBelow,
  useFetchSecretsAt: () => (dto) =>
    fetchProjectSecrets(dto).then(({ secrets }) => mergePersonalSecrets(secrets)),
  useCreateSecretBatch: withMutationMeta(useCreateSecretBatch),
  useUpdateSecretBatch: withMutationMeta(useUpdateSecretBatch),
  useMoveSecrets: withMutationMeta(useMoveSecrets),
  useMoveFolder,
  useFoldersMoveEligibility: useGetFoldersMoveEligibility,
  useFoldersMoveDestinationEligibility: useGetFoldersMoveDestinationEligibility,
  useCreateCommit: withMutationMeta(useCreateCommit),
  useDeleteEnvironment: useDeleteWsEnvironment,
  useCreateSecretImport,
  useUpdateSecretImport,
  useDeleteSecretImport,
  useResyncSecretImport: useResyncSecretReplication
};
