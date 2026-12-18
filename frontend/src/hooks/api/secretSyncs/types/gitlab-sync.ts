import { AppConnection } from "@app/hooks/api/appConnections/enums";
import { SecretSync } from "@app/hooks/api/secretSyncs/enums";
import { TRootSecretSync } from "@app/hooks/api/secretSyncs/types/root-sync";

export enum GitLabSyncScope {
  Project = "project",
  Group = "group"
}

export type TGitLabSync = TRootSecretSync & {
  destination: SecretSync.GitLab;
  destinationConfig:
    | {
        scope: GitLabSyncScope.Project;
        projectId: string;
        projectName: string;
        targetEnvironment?: string;
        shouldProtectSecrets?: boolean;
        shouldMaskSecrets?: boolean;
        shouldHideSecrets?: boolean;
        shouldExpandVariableReferences?: boolean;
      }
    | {
        scope: GitLabSyncScope.Group;
        groupId: string;
        groupName: string;
        targetEnvironment?: string;
        shouldProtectSecrets?: boolean;
        shouldMaskSecrets?: boolean;
        shouldHideSecrets?: boolean;
        shouldExpandVariableReferences?: boolean;
      };
  connection: {
    app: AppConnection.GitLab;
    name: string;
    id: string;
  };
};
