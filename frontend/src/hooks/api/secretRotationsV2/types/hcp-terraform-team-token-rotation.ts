import { AppConnection } from "@app/hooks/api/appConnections/enums";
import { SecretRotation } from "@app/hooks/api/secretRotationsV2";
import {
  TSecretRotationV2Base,
  TSecretRotationV2GeneratedCredentialsResponseBase
} from "@app/hooks/api/secretRotationsV2/types/shared";

export type THcpTerraformTeamTokenRotation = TSecretRotationV2Base & {
  type: SecretRotation.HcpTerraformTeamToken;
  parameters: {
    organizationName: string;
    teamId: string;
    description?: string;
  };
  secretsMapping: {
    tokenId: string;
    token: string;
  };
};

export type THcpTerraformTeamTokenRotationGeneratedCredentials = {
  tokenId: string;
  token: string;
};

export type THcpTerraformTeamTokenRotationGeneratedCredentialsResponse =
  TSecretRotationV2GeneratedCredentialsResponseBase<
    SecretRotation.HcpTerraformTeamToken,
    THcpTerraformTeamTokenRotationGeneratedCredentials
  >;

export type THcpTerraformTeamTokenRotationOption = {
  name: string;
  type: SecretRotation.HcpTerraformTeamToken;
  connection: AppConnection.TerraformCloud;
  template: {
    secretsMapping: THcpTerraformTeamTokenRotation["secretsMapping"];
  };
};
