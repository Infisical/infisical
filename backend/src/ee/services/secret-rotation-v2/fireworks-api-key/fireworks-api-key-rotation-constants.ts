import { AppConnectionProvider } from "@app/domains/platform/app-connections/ce/module";
import { SecretRotation } from "@app/ee/services/secret-rotation-v2/secret-rotation-v2-enums";
import { TSecretRotationV2ListItem } from "@app/ee/services/secret-rotation-v2/secret-rotation-v2-types";

export const FIREWORKS_API_KEY_ROTATION_LIST_OPTION: TSecretRotationV2ListItem = {
  name: "Fireworks Secret",
  type: SecretRotation.FireworksApiKey,
  connection: AppConnectionProvider.Fireworks,
  template: {
    secretsMapping: {
      apiKey: "FIREWORKS_API_KEY"
    }
  }
};
