import {
  CreateHcpTerraformTeamTokenRotationSchema,
  HcpTerraformTeamTokenRotationGeneratedCredentialsSchema,
  HcpTerraformTeamTokenRotationSchema,
  UpdateHcpTerraformTeamTokenRotationSchema
} from "@app/ee/services/secret-rotation-v2/hcp-terraform-team-token";
import { SecretRotation } from "@app/ee/services/secret-rotation-v2/secret-rotation-v2-enums";

import { registerSecretRotationEndpoints } from "./secret-rotation-v2-endpoints";

export const registerHcpTerraformTeamTokenRotationRouter = async (server: FastifyZodProvider) =>
  registerSecretRotationEndpoints({
    type: SecretRotation.HcpTerraformTeamToken,
    server,
    responseSchema: HcpTerraformTeamTokenRotationSchema,
    createSchema: CreateHcpTerraformTeamTokenRotationSchema,
    updateSchema: UpdateHcpTerraformTeamTokenRotationSchema,
    generatedCredentialsSchema: HcpTerraformTeamTokenRotationGeneratedCredentialsSchema
  });
