import { AppConnectionProvider } from "@app/domains/platform/app-connections/ce/module";
import { SecretRotation } from "@app/ee/services/secret-rotation-v2/secret-rotation-v2-enums";
import { TSecretRotationV2ListItem } from "@app/ee/services/secret-rotation-v2/secret-rotation-v2-types";

export const CLOUDFLARE_API_TOKEN_ROTATION_LIST_OPTION: TSecretRotationV2ListItem = {
  name: "Cloudflare API Token",
  type: SecretRotation.CloudflareApiToken,
  connection: AppConnectionProvider.Cloudflare,
  template: {
    secretsMapping: {
      tokenId: "CLOUDFLARE_API_TOKEN_ID",
      apiToken: "CLOUDFLARE_API_TOKEN"
    }
  }
};
