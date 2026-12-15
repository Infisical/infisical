import z from "zod";

import { DiscriminativePick } from "@app/lib/types";

import { TAppConnectionCreateFields } from "../../app-connection-create-fields";
import { AppConnectionProvider } from "../../app-connection-enums";
import {
  AzureKeyVaultConnectionCertificateOutputCredentialsSchema,
  AzureKeyVaultConnectionClientSecretOutputCredentialsSchema,
  AzureKeyVaultConnectionManagedIdentityOutputCredentialsSchema,
  AzureKeyVaultConnectionOAuthOutputCredentialsSchema,
  AzureKeyVaultConnectionSchema,
  ValidateAzureKeyVaultConnectionCredentialsSchema
} from "./azure-key-vault-connection-schemas";

export type TAzureKeyVaultConnection = z.infer<typeof AzureKeyVaultConnectionSchema>;

export type TAzureKeyVaultConnectionInput = z.infer<typeof ValidateAzureKeyVaultConnectionCredentialsSchema> &
  TAppConnectionCreateFields & {
    app: AppConnectionProvider.AzureKeyVault;
  };

export type TValidateAzureKeyVaultConnectionCredentialsSchema = typeof ValidateAzureKeyVaultConnectionCredentialsSchema;

export type TAzureKeyVaultConnectionConfig = DiscriminativePick<
  TAzureKeyVaultConnectionInput,
  "method" | "app" | "credentials"
> & {
  orgId: string;
  projectId?: string | null;
  connection?: { id: string; name: string };
};

export type ExchangeCodeAzureKeyVaultResponse = {
  token_type: string;
  scope: string;
  expires_in: number;
  ext_expires_in: number;
  access_token: string;
  refresh_token: string;
  id_token: string;
};

export type TAzureKeyVaultConnectionCredentials = z.infer<typeof AzureKeyVaultConnectionOAuthOutputCredentialsSchema>;

export type TAzureKeyVaultConnectionClientSecretCredentials = z.infer<
  typeof AzureKeyVaultConnectionClientSecretOutputCredentialsSchema
>;

export type TAzureKeyVaultConnectionCertificateCredentials = z.infer<
  typeof AzureKeyVaultConnectionCertificateOutputCredentialsSchema
>;

export type TAzureKeyVaultConnectionManagedIdentityCredentials = z.infer<
  typeof AzureKeyVaultConnectionManagedIdentityOutputCredentialsSchema
>;
