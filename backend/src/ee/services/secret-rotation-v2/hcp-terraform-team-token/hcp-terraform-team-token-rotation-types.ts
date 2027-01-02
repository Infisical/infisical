import { z } from "zod";

import { TTerraformCloudConnection } from "@app/domains/platform/app-connections/ce/module";

import {
  CreateHcpTerraformTeamTokenRotationSchema,
  HcpTerraformTeamTokenRotationGeneratedCredentialsSchema,
  HcpTerraformTeamTokenRotationListItemSchema,
  HcpTerraformTeamTokenRotationSchema
} from "./hcp-terraform-team-token-rotation-schemas";

export type THcpTerraformTeamTokenRotation = z.infer<typeof HcpTerraformTeamTokenRotationSchema>;

export type THcpTerraformTeamTokenRotationInput = z.infer<typeof CreateHcpTerraformTeamTokenRotationSchema>;

export type THcpTerraformTeamTokenRotationListItem = z.infer<typeof HcpTerraformTeamTokenRotationListItemSchema>;

export type THcpTerraformTeamTokenRotationWithConnection = THcpTerraformTeamTokenRotation & {
  connection: TTerraformCloudConnection;
};

export type THcpTerraformTeamTokenRotationGeneratedCredentials = z.infer<
  typeof HcpTerraformTeamTokenRotationGeneratedCredentialsSchema
>;
