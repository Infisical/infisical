import { AppConnectionProvider } from "@app/domains/platform/app-connections/ce/module";
import { SecretSync } from "@app/services/secret-sync/secret-sync-enums";
import { TSecretSyncListItem } from "@app/services/secret-sync/secret-sync-types";

export const NETLIFY_SYNC_LIST_OPTION: TSecretSyncListItem = {
  name: "Netlify",
  destination: SecretSync.Netlify,
  connection: AppConnectionProvider.Netlify,
  canRemoveSecretsOnDeletion: true,
  canImportSecrets: true
};

export enum NetlifySyncContext {
  All = "all",
  DeployPreview = "deploy-preview",
  Production = "production",
  BranchDeploy = "branch-deploy",
  Dev = "dev",
  Branch = "branch"
}
