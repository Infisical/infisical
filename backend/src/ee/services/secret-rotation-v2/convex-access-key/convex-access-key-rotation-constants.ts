import { AppConnectionProvider } from "@app/domains/platform/app-connections/ce/module";
import { SecretRotation } from "@app/ee/services/secret-rotation-v2/secret-rotation-v2-enums";
import { TSecretRotationV2ListItem } from "@app/ee/services/secret-rotation-v2/secret-rotation-v2-types";

export const CONVEX_ACCESS_KEY_ROTATION_LIST_OPTION: TSecretRotationV2ListItem = {
  name: "Convex Access Key",
  type: SecretRotation.ConvexAccessKey,
  connection: AppConnectionProvider.Convex,
  template: {
    secretsMapping: {
      accessKey: "CONVEX_ACCESS_KEY"
    }
  }
};
