import { z } from "zod";

import { DiscriminativePick } from "@app/lib/types";

import { TAppConnectionCreateFields } from "../../app-connection-create-fields";
import { AppConnectionProvider } from "../../app-connection-enums";
import {
  AzureDevOpsConnectionClientSecretOutputCredentialsSchema,
  AzureDevOpsConnectionManagedIdentityOutputCredentialsSchema,
  AzureDevOpsConnectionOAuthOutputCredentialsSchema,
  AzureDevOpsConnectionSchema,
  ValidateAzureDevOpsConnectionCredentialsSchema
} from "./azure-devops-schemas";

export type TAzureDevOpsConnection = z.infer<typeof AzureDevOpsConnectionSchema>;

export type TAzureDevOpsConnectionInput = z.infer<typeof ValidateAzureDevOpsConnectionCredentialsSchema> &
  TAppConnectionCreateFields & {
    app: AppConnectionProvider.AzureDevOps;
  };

export type TValidateAzureDevOpsConnectionCredentialsSchema = typeof ValidateAzureDevOpsConnectionCredentialsSchema;

export type TAzureDevOpsConnectionConfig = DiscriminativePick<
  TAzureDevOpsConnectionInput,
  "method" | "app" | "credentials"
> & {
  orgId: string;
  projectId?: string | null;
  connection?: { id: string; name: string };
};

export type TAzureDevOpsConnectionCredentials = z.infer<typeof AzureDevOpsConnectionOAuthOutputCredentialsSchema>;

export type TAzureDevOpsConnectionClientSecretCredentials = z.infer<
  typeof AzureDevOpsConnectionClientSecretOutputCredentialsSchema
>;

export type TAzureDevOpsConnectionManagedIdentityCredentials = z.infer<
  typeof AzureDevOpsConnectionManagedIdentityOutputCredentialsSchema
>;

export interface ExchangeCodeAzureDevOpsResponse {
  token_type: string;
  scope: string;
  expires_in: number;
  ext_expires_in: number;
  access_token: string;
  refresh_token: string;
  id_token: string;
}

export interface TAzureDevOpsRegisteredApp {
  id: string;
  appId: string;
  displayName: string;
  description?: string;
  createdDateTime: string;
  identifierUris?: string[];
  signInAudience?: string;
}

export interface TAzureDevOpsListRegisteredAppsResponse {
  "@odata.context": string;
  "@odata.nextLink"?: string;
  value: TAzureDevOpsRegisteredApp[];
}
