import { AppConnectionProvider } from "@app/domains/platform/app-connections/ce/module";
import { SecretRotation } from "@app/ee/services/secret-rotation-v2/secret-rotation-v2-enums";
import { TSecretRotationV2ListItem } from "@app/ee/services/secret-rotation-v2/secret-rotation-v2-types";

export const DATADOG_API_KEY_ROTATION_LIST_OPTION: TSecretRotationV2ListItem = {
  name: "Datadog API Key",
  type: SecretRotation.DatadogApiKey,
  connection: AppConnectionProvider.Datadog,
  template: {
    secretsMapping: {
      apiKeyId: "DATADOG_API_KEY_ID",
      apiKey: "DATADOG_API_KEY"
    }
  }
};
