import { AppConnectionProvider } from "@app/domains/platform/app-connections/ce/module";
import { SecretRotation } from "@app/ee/services/secret-rotation-v2/secret-rotation-v2-enums";
import { TSecretRotationV2ListItem } from "@app/ee/services/secret-rotation-v2/secret-rotation-v2-types";

export const SNOWFLAKE_USER_KEY_PAIR_ROTATION_LIST_OPTION: TSecretRotationV2ListItem = {
  name: "Snowflake User Key Pair",
  type: SecretRotation.SnowflakeUserKeyPair,
  connection: AppConnectionProvider.Snowflake,
  template: {
    secretsMapping: {
      privateKey: "SNOWFLAKE_PRIVATE_KEY",
      publicKey: "SNOWFLAKE_PUBLIC_KEY"
    }
  }
};
