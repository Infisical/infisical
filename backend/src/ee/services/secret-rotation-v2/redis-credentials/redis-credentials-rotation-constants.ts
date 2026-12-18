import { AppConnectionProvider } from "@app/domains/platform/app-connections/ce/module";
import { SecretRotation } from "@app/ee/services/secret-rotation-v2/secret-rotation-v2-enums";
import { TSecretRotationV2ListItem } from "@app/ee/services/secret-rotation-v2/secret-rotation-v2-types";

export const REDIS_CREDENTIALS_ROTATION_LIST_OPTION: TSecretRotationV2ListItem = {
  name: "Redis Credentials",
  type: SecretRotation.RedisCredentials,
  connection: AppConnectionProvider.Redis,
  template: {
    secretsMapping: {
      username: "REDIS_USERNAME",
      password: "REDIS_PASSWORD"
    }
  }
};
