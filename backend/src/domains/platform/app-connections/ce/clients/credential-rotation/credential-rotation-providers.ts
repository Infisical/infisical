import { AppConnectionCredentialRotationStrategy } from "../../models/credential-rotation/app-connection-credential-rotation-enums";
import { TCredentialRotationProviderFactory, TCredentialRotationProviders } from "../../services/dependencies";
import { azureClientSecretRotationProviderFactory } from "./azure-client-secret/provider";
import { ldapCredentialRotationProviderFactory } from "./ldap/provider";

export const CREDENTIAL_ROTATION_PROVIDERS: TCredentialRotationProviders = {
  [AppConnectionCredentialRotationStrategy.AzureClientSecret]:
    azureClientSecretRotationProviderFactory as TCredentialRotationProviderFactory,
  [AppConnectionCredentialRotationStrategy.LdapPassword]:
    ldapCredentialRotationProviderFactory as TCredentialRotationProviderFactory
};
