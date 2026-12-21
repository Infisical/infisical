import { AppConnectionProvider } from "@app/domains/platform/app-connections/ce/module";
import { SecretRotation } from "@app/ee/services/secret-rotation-v2/secret-rotation-v2-enums";
import { TSecretRotationV2ListItem } from "@app/ee/services/secret-rotation-v2/secret-rotation-v2-types";

export const OPEN_ROUTER_API_KEY_ROTATION_LIST_OPTION: TSecretRotationV2ListItem = {
  name: "OpenRouter API Key",
  type: SecretRotation.OpenRouterApiKey,
  connection: AppConnectionProvider.OpenRouter,
  template: {
    secretsMapping: {
      apiKey: "OPEN_ROUTER_API_KEY"
    }
  }
};
