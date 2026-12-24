import z from "zod";

import { DiscriminativePick } from "@app/lib/types";

import { TAppConnectionCreateFields } from "../../app-connection-create-fields";
import { AppConnectionProvider } from "../../app-connection-enums";
import {
  TerraformCloudConnectionSchema,
  ValidateTerraformCloudConnectionCredentialsSchema
} from "./terraform-cloud-connection-schemas";

export type TTerraformCloudConnection = z.infer<typeof TerraformCloudConnectionSchema>;

export type TTerraformCloudConnectionInput = z.infer<typeof ValidateTerraformCloudConnectionCredentialsSchema> &
  TAppConnectionCreateFields & {
    app: AppConnectionProvider.TerraformCloud;
  };

export type TValidateTerraformCloudConnectionCredentialsSchema =
  typeof ValidateTerraformCloudConnectionCredentialsSchema;

export type TTerraformCloudConnectionConfig = DiscriminativePick<
  TTerraformCloudConnectionInput,
  "method" | "app" | "credentials"
> & {
  orgId: string;
};

export type TTerraformCloudVariableSet = {
  id: string;
  name: string;
  description?: string;
  global?: boolean;
};

export type TTerraformCloudWorkspace = {
  id: string;
  name: string;
};

export type TTerraformCloudOrganization = {
  id: string;
  name: string;
  variableSets: TTerraformCloudVariableSet[];
  workspaces: TTerraformCloudWorkspace[];
};

export type TTerraformCloudOrganizationName = {
  id: string;
  name: string;
};

export type TTerraformCloudTeam = {
  id: string;
  name: string;
};
