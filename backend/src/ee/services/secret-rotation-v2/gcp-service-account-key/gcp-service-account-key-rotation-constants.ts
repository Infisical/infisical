import { AppConnectionProvider } from "@app/domains/platform/app-connections/ce/module";
import { SecretRotation } from "@app/ee/services/secret-rotation-v2/secret-rotation-v2-enums";
import { TSecretRotationV2ListItem } from "@app/ee/services/secret-rotation-v2/secret-rotation-v2-types";

export const GCP_SERVICE_ACCOUNT_KEY_ROTATION_LIST_OPTION: TSecretRotationV2ListItem = {
  name: "GCP Service Account Key",
  type: SecretRotation.GcpServiceAccountKey,
  connection: AppConnectionProvider.GCP,
  template: {
    secretsMapping: {
      serviceAccountKey: "GCP_SERVICE_ACCOUNT_KEY"
    }
  }
};
