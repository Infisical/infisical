import { AppConnection } from "@app/hooks/api/appConnections/enums";

export enum AuthProvider {
  OKTA_SAML = "okta-saml",
  AZURE_SAML = "azure-saml",
  JUMPCLOUD_SAML = "jumpcloud-saml",
  KEYCLOAK_SAML = "keycloak-saml",
  GOOGLE_SAML = "google-saml",
  AUTH0_SAML = "auth0-saml"
}

export const ssoAuthProviders: {
  name: string;
  value: AuthProvider;
  docsUrl: string;
  connection?: AppConnection;
}[] = [
  { name: "Okta", value: AuthProvider.OKTA_SAML, docsUrl: "okta", connection: AppConnection.Okta },
  {
    name: "Azure / Entra",
    value: AuthProvider.AZURE_SAML,
    docsUrl: "azure",
    connection: AppConnection.AzureEntraId
  },
  { name: "JumpCloud", value: AuthProvider.JUMPCLOUD_SAML, docsUrl: "jumpcloud" },
  { name: "Keycloak", value: AuthProvider.KEYCLOAK_SAML, docsUrl: "keycloak-saml" },
  {
    name: "Google",
    value: AuthProvider.GOOGLE_SAML,
    docsUrl: "google-saml",
    connection: AppConnection.GCP
  },
  {
    name: "Auth0",
    value: AuthProvider.AUTH0_SAML,
    docsUrl: "auth0-saml",
    connection: AppConnection.Auth0
  }
];
