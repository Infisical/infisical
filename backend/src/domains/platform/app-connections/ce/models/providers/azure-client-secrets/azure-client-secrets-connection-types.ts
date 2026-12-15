import { z } from "zod";

import { DiscriminativePick } from "@app/lib/types";

import { TAppConnectionCreateFields } from "../../app-connection-create-fields";
import { AppConnectionProvider } from "../../app-connection-enums";
import {
  AzureClientSecretsConnectionCertificateOutputCredentialsSchema,
  AzureClientSecretsConnectionClientSecretOutputCredentialsSchema,
  AzureClientSecretsConnectionManagedIdentityOutputCredentialsSchema,
  AzureClientSecretsConnectionOAuthOutputCredentialsSchema,
  AzureClientSecretsConnectionSchema,
  ValidateAzureClientSecretsConnectionCredentialsSchema
} from "./azure-client-secrets-connection-schemas";

export type TAzureClientSecretsConnection = z.infer<typeof AzureClientSecretsConnectionSchema>;

export type TAzureClientSecretsConnectionInput = z.infer<typeof ValidateAzureClientSecretsConnectionCredentialsSchema> &
  TAppConnectionCreateFields & {
    app: AppConnectionProvider.AzureClientSecrets;
  };

export type TValidateAzureClientSecretsConnectionCredentialsSchema =
  typeof ValidateAzureClientSecretsConnectionCredentialsSchema;

export type TAzureClientSecretsConnectionConfig = DiscriminativePick<
  TAzureClientSecretsConnectionInput,
  "method" | "app" | "credentials"
> & {
  orgId: string;
  projectId?: string | null;
  connection?: { id: string; name: string };
};

export type TAzureClientSecretsConnectionCredentials = z.infer<
  typeof AzureClientSecretsConnectionOAuthOutputCredentialsSchema
>;

export type TAzureClientSecretsConnectionClientSecretCredentials = z.infer<
  typeof AzureClientSecretsConnectionClientSecretOutputCredentialsSchema
>;

export type TAzureClientSecretsConnectionCertificateCredentials = z.infer<
  typeof AzureClientSecretsConnectionCertificateOutputCredentialsSchema
>;

export type TAzureClientSecretsConnectionManagedIdentityCredentials = z.infer<
  typeof AzureClientSecretsConnectionManagedIdentityOutputCredentialsSchema
>;

export interface ExchangeCodeAzureClientSecretsResponse {
  token_type: string;
  scope: string;
  expires_in: number;
  ext_expires_in: number;
  access_token: string;
  refresh_token: string;
  id_token: string;
}

export interface TAzureClientSecretsRegisteredApp {
  id: string;
  appId: string;
  displayName: string;
  description?: string;
  createdDateTime: string;
  identifierUris?: string[];
  signInAudience?: string;
}

export interface TAzureClientSecretsListRegisteredAppsResponse {
  "@odata.context": string;
  "@odata.nextLink"?: string;
  value: TAzureClientSecretsRegisteredApp[];
}

export interface TAzureClientSecret {
  keyId: string;
  displayName?: string;
  startDateTime: string;
  endDateTime: string;
  secretText?: string;
}
