import { z } from "zod";

import { CreateAppConnectionCredentialRotationSchema } from "./app-connection-credential-rotation-schemas";
import {
  TAzureClientSecretCredentialRotationCredentials,
  TAzureClientSecretGeneratedCredential,
  TAzureClientSecretStrategyConfig
} from "./azure-client-secret-credential-rotation-types";
import {
  TLdapCredentialRotationCredentials,
  TLdapGeneratedCredential,
  TLdapStrategyConfig
} from "./ldap-credential-rotation-types";

export type TCreateAppConnectionCredentialRotationSchema = z.infer<typeof CreateAppConnectionCredentialRotationSchema>;

// Union of all strategy configs — expands as providers are added
export type TAppConnectionCredentialRotationStrategyConfig = TAzureClientSecretStrategyConfig | TLdapStrategyConfig;

// Union of all individual generated credential types — expands as providers are added
export type TAppConnectionCredentialRotationGeneratedCredential =
  | TAzureClientSecretGeneratedCredential
  | TLdapGeneratedCredential;

// Union of all individual credentials types — expands as providers are added
export type TAppConnectionCredentialCredentials =
  | TAzureClientSecretCredentialRotationCredentials
  | TLdapCredentialRotationCredentials;

export type TAppConnectionCredentialRotationGeneratedCredentials =
  (TAppConnectionCredentialRotationGeneratedCredential | null)[];
