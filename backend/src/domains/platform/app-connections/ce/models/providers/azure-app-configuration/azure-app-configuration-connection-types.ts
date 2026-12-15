import z from "zod";

import { DiscriminativePick } from "@app/lib/types";

import { TAppConnectionCreateFields } from "../../app-connection-create-fields";
import { AppConnectionProvider } from "../../app-connection-enums";
import {
  AzureAppConfigurationConnectionClientSecretOutputCredentialsSchema,
  AzureAppConfigurationConnectionManagedIdentityOutputCredentialsSchema,
  AzureAppConfigurationConnectionOAuthOutputCredentialsSchema,
  AzureAppConfigurationConnectionSchema,
  ValidateAzureAppConfigurationConnectionCredentialsSchema
} from "./azure-app-configuration-connection-schemas";

export type TAzureAppConfigurationConnection = z.infer<typeof AzureAppConfigurationConnectionSchema>;

export type TAzureAppConfigurationConnectionInput = z.infer<
  typeof ValidateAzureAppConfigurationConnectionCredentialsSchema
> &
  TAppConnectionCreateFields & {
    app: AppConnectionProvider.AzureAppConfiguration;
  };

export type TValidateAzureAppConfigurationConnectionCredentialsSchema =
  typeof ValidateAzureAppConfigurationConnectionCredentialsSchema;

export type TAzureAppConfigurationConnectionConfig = DiscriminativePick<
  TAzureAppConfigurationConnectionInput,
  "method" | "app" | "credentials"
> & {
  orgId: string;
  projectId?: string | null;
  connection?: { id: string; name: string };
};

export type ExchangeCodeAzureAppConfigurationResponse = {
  token_type: string;
  scope: string;
  expires_in: number;
  ext_expires_in: number;
  access_token: string;
  refresh_token: string;
  id_token: string;
};

export type TAzureAppConfigurationConnectionCredentials = z.infer<
  typeof AzureAppConfigurationConnectionOAuthOutputCredentialsSchema
>;

export type TAzureAppConfigurationConnectionClientSecretCredentials = z.infer<
  typeof AzureAppConfigurationConnectionClientSecretOutputCredentialsSchema
>;

export type TAzureAppConfigurationConnectionManagedIdentityCredentials = z.infer<
  typeof AzureAppConfigurationConnectionManagedIdentityOutputCredentialsSchema
>;
