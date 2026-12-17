import { z } from "zod";

import { BaseSecretRotationSchema } from "@app/components/secret-rotations-v2/forms/schemas/base-secret-rotation-v2-schema";
import { SecretRotation } from "@app/hooks/api/secretRotationsV2";

export const HCP_TERRAFORM_TEAM_TOKEN_DESCRIPTION_PREFIX_MAX_LENGTH = 200;

export const HcpTerraformTeamTokenRotationSchema = z
  .object({
    type: z.literal(SecretRotation.HcpTerraformTeamToken),
    parameters: z.object({
      organizationName: z.string().trim().min(1, "Organization name required"),
      teamId: z.string().trim().min(1, "Team required"),
      description: z
        .string()
        .trim()
        .max(
          HCP_TERRAFORM_TEAM_TOKEN_DESCRIPTION_PREFIX_MAX_LENGTH,
          `Description prefix cannot exceed ${HCP_TERRAFORM_TEAM_TOKEN_DESCRIPTION_PREFIX_MAX_LENGTH} characters`
        )
        .optional()
    }),
    secretsMapping: z.object({
      tokenId: z.string().trim().min(1, "Token ID secret name required"),
      token: z.string().trim().min(1, "Token secret name required")
    })
  })
  .merge(BaseSecretRotationSchema);
