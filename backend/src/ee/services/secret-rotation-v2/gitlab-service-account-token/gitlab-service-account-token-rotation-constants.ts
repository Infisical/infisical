import { AppConnectionProvider } from "@app/domains/platform/app-connections/ce/module";
import { SecretRotation } from "@app/ee/services/secret-rotation-v2/secret-rotation-v2-enums";
import { TSecretRotationV2ListItem } from "@app/ee/services/secret-rotation-v2/secret-rotation-v2-types";

export const GITLAB_SERVICE_ACCOUNT_TOKEN_ROTATION_LIST_OPTION: TSecretRotationV2ListItem = {
  name: "GitLab Service Account Token",
  type: SecretRotation.GitLabServiceAccountToken,
  connection: AppConnectionProvider.GitLab,
  template: {
    secretsMapping: {
      tokenId: "GITLAB_SERVICE_ACCOUNT_TOKEN_ID",
      token: "GITLAB_SERVICE_ACCOUNT_TOKEN"
    }
  }
};
