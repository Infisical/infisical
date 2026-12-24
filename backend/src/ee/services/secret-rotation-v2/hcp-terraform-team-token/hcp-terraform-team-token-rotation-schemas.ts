import { z } from "zod";

import { SecretRotation } from "@app/ee/services/secret-rotation-v2/secret-rotation-v2-enums";
import {
  BaseCreateSecretRotationSchema,
  BaseSecretRotationSchema,
  BaseUpdateSecretRotationSchema
} from "@app/ee/services/secret-rotation-v2/secret-rotation-v2-schemas";
import { SecretRotations } from "@app/lib/api-docs";
import { SecretNameSchema } from "@app/server/lib/schemas";
import { AppConnectionProvider } from "@app/domains/platform/app-connections/ce/module";

import { HCP_TERRAFORM_TEAM_TOKEN_DESCRIPTION_PREFIX_MAX_LENGTH } from "./hcp-terraform-team-token-rotation-constants";

export const HcpTerraformTeamTokenRotationGeneratedCredentialsSchema = z
  .object({
    tokenId: z.string().describe(SecretRotations.GENERATED_CREDENTIALS.HCP_TERRAFORM_TEAM_TOKEN.tokenId),
    token: z.string().describe(SecretRotations.GENERATED_CREDENTIALS.HCP_TERRAFORM_TEAM_TOKEN.token)
  })
  .array()
  .min(1)
  .max(2);

const HcpTerraformTeamTokenRotationParametersSchema = z.object({
  organizationName: z
    .string()
    .trim()
    .min(1, "Organization name required")
    .max(255, "Organization name cannot exceed 255 characters")
    .describe(SecretRotations.PARAMETERS.HCP_TERRAFORM_TEAM_TOKEN.organizationName),
  teamId: z
    .string()
    .trim()
    .min(1, "Team ID required")
    .max(255, "Team ID cannot exceed 255 characters")
    .describe(SecretRotations.PARAMETERS.HCP_TERRAFORM_TEAM_TOKEN.teamId),
  description: z
    .string()
    .trim()
    .max(
      HCP_TERRAFORM_TEAM_TOKEN_DESCRIPTION_PREFIX_MAX_LENGTH,
      `Description prefix cannot exceed ${HCP_TERRAFORM_TEAM_TOKEN_DESCRIPTION_PREFIX_MAX_LENGTH} characters`
    )
    .optional()
    .describe(SecretRotations.PARAMETERS.HCP_TERRAFORM_TEAM_TOKEN.description)
});

const HcpTerraformTeamTokenRotationSecretsMappingSchema = z.object({
  tokenId: SecretNameSchema.describe(SecretRotations.SECRETS_MAPPING.HCP_TERRAFORM_TEAM_TOKEN.tokenId),
  token: SecretNameSchema.describe(SecretRotations.SECRETS_MAPPING.HCP_TERRAFORM_TEAM_TOKEN.token)
});

export const HcpTerraformTeamTokenRotationTemplateSchema = z.object({
  secretsMapping: z.object({
    tokenId: z.string(),
    token: z.string()
  })
});

export const HcpTerraformTeamTokenRotationSchema = BaseSecretRotationSchema(
  SecretRotation.HcpTerraformTeamToken
).extend({
  type: z.literal(SecretRotation.HcpTerraformTeamToken),
  parameters: HcpTerraformTeamTokenRotationParametersSchema,
  secretsMapping: HcpTerraformTeamTokenRotationSecretsMappingSchema
});

export const CreateHcpTerraformTeamTokenRotationSchema = BaseCreateSecretRotationSchema(
  SecretRotation.HcpTerraformTeamToken
).extend({
  parameters: HcpTerraformTeamTokenRotationParametersSchema,
  secretsMapping: HcpTerraformTeamTokenRotationSecretsMappingSchema
});

export const UpdateHcpTerraformTeamTokenRotationSchema = BaseUpdateSecretRotationSchema(
  SecretRotation.HcpTerraformTeamToken
).extend({
  parameters: HcpTerraformTeamTokenRotationParametersSchema.optional(),
  secretsMapping: HcpTerraformTeamTokenRotationSecretsMappingSchema.optional()
});

export const HcpTerraformTeamTokenRotationListItemSchema = z.object({
  name: z.literal("HCP Terraform Team Token"),
  connection: z.literal(AppConnectionProvider.TerraformCloud),
  type: z.literal(SecretRotation.HcpTerraformTeamToken),
  template: HcpTerraformTeamTokenRotationTemplateSchema
});
