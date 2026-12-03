import { TActorInput } from "@app/lib/types";

export enum SamlProviders {
  OKTA_SAML = "okta-saml",
  AZURE_SAML = "azure-saml",
  JUMPCLOUD_SAML = "jumpcloud-saml",
  GOOGLE_SAML = "google-saml",
  KEYCLOAK_SAML = "keycloak-saml",
  AUTH0_SAML = "auth0-saml"
}

// Non-secret config fields recorded on create and update audit events.
export const SAML_CONFIG_AUDIT_FIELDS = [
  "authProvider",
  "isActive",
  "entryPoint",
  "issuer",
  "enableGroupSync",
  "mfaSignalAttribute",
  "mfaAuthnContexts",
  "mfaAttributeValues"
] as const;

export type TSamlConfigAuditFields = Pick<TCreateSamlCfgDTO, (typeof SAML_CONFIG_AUDIT_FIELDS)[number]>;

export type TCreateSamlCfgDTO = {
  authProvider: SamlProviders;
  isActive: boolean;
  entryPoint: string;
  issuer: string;
  idpCert: string;
  enableGroupSync?: boolean;
  mfaSignalAttribute?: string | null;
  mfaAuthnContexts?: string[] | null;
  mfaAttributeValues?: string[] | null;
} & TActorInput;
