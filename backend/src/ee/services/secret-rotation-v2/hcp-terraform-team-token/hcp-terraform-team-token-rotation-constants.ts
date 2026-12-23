import { SecretRotation } from "@app/ee/services/secret-rotation-v2/secret-rotation-v2-enums";
import { TSecretRotationV2ListItem } from "@app/ee/services/secret-rotation-v2/secret-rotation-v2-types";
import { AppConnectionProvider } from "@app/domains/platform/app-connections/ce/module";

// The prefix plus `-infisical-` and a millisecond timestamp has to stay a reasonable description.
export const HCP_TERRAFORM_TEAM_TOKEN_DESCRIPTION_PREFIX_MAX_LENGTH = 200;

// A token stays valid through the rotation that retires it: two intervals (active, then inactive) plus padding.
export const HCP_TERRAFORM_TEAM_TOKEN_EXPIRY_PADDING_DAYS = 3;

export const HCP_TERRAFORM_TEAM_TOKEN_PERMISSION_HINT =
  'The connection token must be an organization owner token or a user or team token with the "Manage teams" permission.';

export const HCP_TERRAFORM_TEAM_TOKEN_ROTATION_LIST_OPTION: TSecretRotationV2ListItem = {
  name: "HCP Terraform Team Token",
  type: SecretRotation.HcpTerraformTeamToken,
  connection: AppConnectionProvider.TerraformCloud,
  template: {
    secretsMapping: {
      tokenId: "HCP_TERRAFORM_TEAM_TOKEN_ID",
      token: "HCP_TERRAFORM_TEAM_TOKEN"
    }
  }
};
