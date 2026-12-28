import { AppConnectionProvider } from "@app/domains/platform/app-connections/ce/module";
import { SecretRotation } from "@app/ee/services/secret-rotation-v2/secret-rotation-v2-enums";
import { TSecretRotationV2ListItem } from "@app/ee/services/secret-rotation-v2/secret-rotation-v2-types";

export const SUPABASE_API_KEY_ROTATION_LIST_OPTION: TSecretRotationV2ListItem = {
  name: "Supabase API Key",
  type: SecretRotation.SupabaseApiKey,
  connection: AppConnectionProvider.Supabase,
  template: {
    secretsMapping: {
      apiKey: "SUPABASE_API_KEY"
    }
  }
};
